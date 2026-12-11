// The full-text session search, as the server, the runner's
// `ama agent search`, the page, and the CLI share it: the query parameters
// of GET /api/search and their checks, the JS regex that marks a match, the
// JSON that a machine answers, and the JSON of the dashboard's answer.
//
// The page bundle imports this file, so, like view.ts, it imports only types
// and page-safe code, and uses no server, Bun, or DOM APIs.

import { paramErrors } from "./view.ts";

export const SEARCH_CASES = ["ignore", "smart", "sensitive"] as const;
export type SearchCase = (typeof SEARCH_CASES)[number];

/** Which sessions to search: ama's open agents, its closed ones, the sessions that ama did not start, or all. */
export const SEARCH_STATES = ["all", "open", "closed", "outside"] as const;
export type SearchStateFilter = (typeof SEARCH_STATES)[number];

export const SEARCH_HARNESSES = [
  "all",
  "claude",
  "codex",
  "pi",
  "antigravity",
  "grok",
] as const;
export type SearchHarnessFilter = (typeof SEARCH_HARNESSES)[number];

export const DEFAULT_SEARCH_LIMIT = 40;
export const MAX_SEARCH_LIMIT = 100;

export interface SearchQuery {
  /** The text to find, or a regex when `regex` holds. Kept as given, spaces too. */
  q: string;
  regex: boolean;
  /** Match whole words only. */
  word: boolean;
  case: SearchCase;
  /** "all", or a machine's ID or label. */
  machine: string;
  state: SearchStateFilter;
  harness: SearchHarnessFilter;
  /** The most sessions to answer. */
  limit: number;
  /** An agent's name ("machine:ID") to leave out, such as the agent that searches. */
  excludeAgent: string | null;
}

export const SEARCH_PARAMS = [
  "q",
  "regex",
  "word",
  "case",
  "machine",
  "state",
  "harness",
  "limit",
  "exclude_agent",
] as const;

const DEFAULTS: Omit<SearchQuery, "q"> = {
  regex: false,
  word: false,
  case: "ignore",
  machine: "all",
  state: "all",
  harness: "all",
  limit: DEFAULT_SEARCH_LIMIT,
  excludeAgent: null,
};

/**
 * Reads the query of GET /api/search. It checks the names and values of the
 * parameters and that a regex compiles, but not that the machine exists:
 * the server checks that against its machines.
 */
export function parseSearchQuery(
  params: URLSearchParams,
): { ok: true; query: SearchQuery } | { ok: false; error: string } {
  const errors = paramErrors(params, SEARCH_PARAMS);
  const flag = (name: string): boolean => {
    const value = params.get(name);
    if (value === null || value === "0" || value === "false") return false;
    if (value === "1" || value === "true") return true;
    errors.push(`${name} must be 1, true, 0, or false, not "${value}"`);
    return false;
  };
  const choose = <T extends string>(
    name: string,
    allowed: readonly T[],
    fallback: T,
  ): T => {
    const value = params.get(name);
    if (value === null) return fallback;
    if ((allowed as readonly string[]).includes(value)) return value as T;
    errors.push(`${name} must be one of ${allowed.join(", ")}, not "${value}"`);
    return fallback;
  };

  const q = params.get("q") ?? "";
  if (q.trim() === "") errors.push("give q, the text to find");
  let limit = DEFAULT_SEARCH_LIMIT;
  const limitText = params.get("limit");
  if (limitText !== null) {
    const n = Number(limitText);
    if (/^\d+$/.test(limitText) && n >= 1 && n <= MAX_SEARCH_LIMIT) limit = n;
    else
      errors.push(
        `limit must be a whole number from 1 to ${MAX_SEARCH_LIMIT}, not "${limitText}"`,
      );
  }
  const query: SearchQuery = {
    q,
    regex: flag("regex"),
    word: flag("word"),
    case: choose("case", SEARCH_CASES, DEFAULTS.case),
    machine: params.get("machine") || DEFAULTS.machine,
    state: choose("state", SEARCH_STATES, DEFAULTS.state),
    harness: choose("harness", SEARCH_HARNESSES, DEFAULTS.harness),
    limit,
    excludeAgent: params.get("exclude_agent") || null,
  };
  if (query.regex && q.trim() !== "") {
    const error = searchRegexError(query);
    if (error) errors.push(error);
  }
  return errors.length
    ? { ok: false, error: errors.join("; ") }
    : { ok: true, query };
}

/** The query as parameters of GET /api/search, without the ones at their defaults. */
export function searchQueryParams(
  query: Partial<SearchQuery>,
): URLSearchParams {
  const params = new URLSearchParams();
  if (query.q) params.set("q", query.q);
  if (query.regex) params.set("regex", "1");
  if (query.word) params.set("word", "1");
  const differs = <K extends keyof typeof DEFAULTS>(key: K, name: string) => {
    const value = query[key];
    if (value !== undefined && value !== null && value !== DEFAULTS[key])
      params.set(name, String(value));
  };
  differs("case", "case");
  differs("machine", "machine");
  differs("state", "state");
  differs("harness", "harness");
  differs("limit", "limit");
  differs("excludeAgent", "exclude_agent");
  return params;
}

type RegexQuery = Pick<SearchQuery, "q" | "regex" | "word" | "case">;

/**
 * The pattern and flags of the query's regex: the text with its
 * metacharacters escaped unless `regex`, between word boundaries for `word`,
 * and case-sensitive for "sensitive", or for "smart" when the text holds a
 * capital letter, as ripgrep's --smart-case. The flag "u" reads \p{L}
 * and the like as ripgrep does, and refuses escapes that mean nothing.
 */
function regexParts(query: RegexQuery): { source: string; flags: string } {
  const text = query.regex
    ? query.q
    : query.q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  // A word character as ripgrep's -w counts it, also beyond ASCII (\b in a
  // JS regex knows only [A-Za-z0-9_], also with the flag "u").
  const source = query.word
    ? `(?<![\\p{L}\\p{N}_])(?:${text})(?![\\p{L}\\p{N}_])`
    : text;
  const sensitive =
    query.case === "sensitive" ||
    (query.case === "smart" && /[A-Z]/.test(query.q));
  return { source, flags: sensitive ? "gu" : "giu" };
}

/** The global regex that marks the query's matches, or null for an empty text or a regex that does not compile. */
export function buildSearchRegex(query: RegexQuery): RegExp | null {
  if (query.q === "") return null;
  const { source, flags } = regexParts(query);
  try {
    return new RegExp(source, flags);
  } catch {
    return null;
  }
}

/** Why the query's regex does not compile, or null when it does. */
export function searchRegexError(query: RegexQuery): string | null {
  const { source, flags } = regexParts(query);
  try {
    new RegExp(source, flags);
    return null;
  } catch (error) {
    return `q is no valid regex: ${error instanceof Error ? error.message : String(error)}`;
  }
}

// What a machine answers: the JSON of `ama agent search`.

export type SearchSnippetKind = "prompt" | "reply" | "tool" | "thinking";

/** How many matches of a session /search and `ama search` show until Robert asks for all. */
export const PREVIEW_SNIPPETS = 5;

/** Whether a match is in what Robert and the agent said to each other, which a cut keeps before thinking and tool runs. */
export const isTalk = (kind: SearchSnippetKind): boolean =>
  kind === "prompt" || kind === "reply";

/**
 * The places of the snippets that a cut to `limit` keeps, in their order:
 * all of them while they fit, and else the first prompts and replies, and
 * then the first thinking and tool runs while room is left. A session's
 * snippets come newest first, so a cut keeps the newest of each.
 */
export function previewSnippetIndices(
  snippets: readonly { kind: SearchSnippetKind }[],
  limit = PREVIEW_SNIPPETS,
): number[] {
  if (snippets.length <= limit) return snippets.map((_, i) => i);
  const talk: number[] = [];
  const rest: number[] = [];
  for (const [i, s] of snippets.entries())
    (isTalk(s.kind) ? talk : rest).push(i);
  return [...talk, ...rest].slice(0, limit).sort((a, b) => a - b);
}

export interface MachineSearchSnippet {
  kind: SearchSnippetKind;
  time: string | null;
  /** Block part "<at>.<n>.<stamp>" for deep linking (src/view/agent-links.ts), or null when unavailable. */
  block: string | null;
  /** Tool name when kind === "tool", e.g. "Bash", "Edit". */
  tool?: string;
  /** Clean parsed text excerpt around the match. */
  text: string;
  /** Earlier stint harness name when matched in an earlier stint of a switched conversation. */
  stint?: string;
  /** Subagent ID/label when matched inside a harness subagent transcript. */
  subagent?: string;
  /** The transcript file that holds the match, and the match's 1-based line in it. */
  file?: string;
  line?: number;
}

export interface MachineSearchSession {
  /** For ama sessions: the agent record's ID. For outside sessions: session ID (or Pi file path). */
  id: string;
  origin: "ama" | "outside";
  /** For ama sessions: true while open, false when closed. */
  open?: boolean;
  /** For ama sub-agents: parent agent ID, else null. */
  parentId?: string | null;
  harness: "claude" | "codex" | "pi" | "antigravity" | "grok" | "fake";
  /** Agent name (ama) or title / first prompt (outside). */
  name: string | null;
  session: {
    agent: string;
    kind: "id" | "path";
    value: string;
    configDir?: string;
  };
  cwd: string | null;
  workspace?: string | null;
  model?: string | null;
  /** Harness switch trail, e.g. "claude → codex". */
  switched?: string | null;
  closedAt?: number | null;
  /** The session's transcript file: the one of its newest matching file, an outside subagent's parent's. */
  file?: string;
  /** Latest mtime across matched files of this session, in ms since epoch. */
  modifiedAt: number;
  matches: number;
  matchesMore?: boolean;
  snippets: MachineSearchSnippet[];
}

/**
 * What `ama agent search --json` reads on stdin: the query, and what only the
 * machine's search takes, its time limit in ms and the extra config folders.
 */
export interface MachineSearchRequest {
  q: string;
  regex: boolean;
  word: boolean;
  case: SearchCase;
  state: SearchStateFilter;
  harness: SearchHarnessFilter;
  limit: number;
  excludeAgent?: string;
  timeout?: number;
  folders?: string[];
}

export interface MachineSearchAnswer {
  sessions: MachineSearchSession[];
  /** Number of matching candidate files skipped due to candidate/time caps. */
  unchecked: number;
  /** True if rg exited with code 2 (some unreadable paths) or hit the time cap. */
  partial: boolean;
  warning?: string;
  durationMs: number;
}

// What the dashboard answers: the JSON of GET /api/search, which the CLI's
// `ama search` and the /search page read.

export interface SearchMachineStatus {
  id: string;
  label: string;
  status: "ok" | "offline" | "timeout" | "error";
  count: number;
  unchecked: number;
  partial: boolean;
  durationMs?: number;
  error?: string;
}

export interface SearchSnippetJson {
  kind: SearchSnippetKind;
  time: string | null;
  block: string | null;
  /** Dashboard URL path with #block=... (or session path), null for outside sessions. */
  address: string | null;
  /** Canonical ama link "ama:<machine>:<id>#<block>" or "ama:<machine>:<id>", null for outside. */
  amaLink: string | null;
  tool?: string;
  text: string;
  stint?: string;
  subagent?: string;
  /** The transcript file that holds the match on its machine, and the match's 1-based line in it. */
  file?: string | null;
  line?: number | null;
}

export interface SearchResultJson {
  key: string;
  machine: string;
  target: string;
  state: "open" | "closed" | "outside";
  /** For open agents: live status ("working", "needs_you", "blocked", "done", "in_progress", "unsummarized", "silenced", "idle"). */
  status?: string;
  agentId: string | null;
  parentId: string | null;
  /** Display name (agent name for ama; title or first prompt for outside). */
  name: string;
  harness: string;
  model: string | null;
  workspace: string | null;
  /**
   * The agent's labels, its workspace's included, in the order of their
   * names: none for a session outside ama. Missing in a snapshot that the
   * page kept from before labels.
   */
  labels?: string[];
  /** Those of `labels` that only the AI summary gave an open agent, when there are any. */
  aiLabels?: string[];
  cwd: string | null;
  /** Short non-default config folder for outside sessions (e.g. "~/.codex-private"), else null. */
  configDir: string | null;
  work: string | null;
  switched: string | null;
  closedAt: string | null;
  modifiedAt: string;
  address: string | null;
  amaLink: string | null;
  /** Copyable terminal resume command (always present for outside sessions when resolvable). */
  resumeCommand: string | null;
  /** The session's transcript file on its machine. */
  file?: string | null;
  matches: number;
  matchesMore?: boolean;
  snippets: SearchSnippetJson[];
}

export interface SearchAnswerJson {
  query: Omit<SearchQuery, "excludeAgent">;
  machines: SearchMachineStatus[];
  results: SearchResultJson[];
}

/**
 * The part of a snippet's text that a line shows: for a tool call the line
 * that holds the match, and else the text from a little before the first
 * match, so that a long excerpt does not cut its match off. It keeps the
 * text's whitespace, so a match that spans spaces or lines is marked too:
 * the page's CSS shows each run of whitespace as one space.
 */
export function snippetExcerpt(
  snippet: Pick<SearchSnippetJson, "kind" | "text">,
  regex: RegExp | null,
): string {
  const text = snippet.text;
  const first = regex ? text.matchAll(regex).next().value : undefined;
  if (snippet.kind === "tool" && first) {
    // The line that holds the match, unless the match spans lines.
    const start = text.lastIndexOf("\n", first.index) + 1;
    const end = text.indexOf("\n", first.index);
    if (end < 0 || end >= first.index + first[0].length) {
      const line = text.slice(start, end < 0 ? undefined : end);
      // An empty match, such as "$" after a last newline, can fall on an
      // empty line: the first line with text shows then.
      if (line.trim() !== "") return line;
      return text.split("\n").find((l) => l.trim() !== "") ?? text;
    }
  }
  const at = first?.index ?? 0;
  if (at < 40) return text;
  const space = text.slice(at - 36, at).search(/\s/);
  return `…${text.slice(space < 0 ? at - 36 : at - 36 + space + 1)}`;
}

/** The most characters of text after a line's `file:line:` in an export, since a transcript's line can be very long. */
export const EXPORT_LINE_CHARS = 500;

/** Text on one line, with each run of whitespace as one space, cut to EXPORT_LINE_CHARS. */
function exportLine(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  if (flat.length <= EXPORT_LINE_CHARS) return flat;
  let end = EXPORT_LINE_CHARS - 1;
  // Never cut a character beyond the BMP, such as an emoji, in two.
  if ((flat.charCodeAt(end) & 0xfc00) === 0xdc00) end--;
  return `${flat.slice(0, end)}…`;
}

/** A time as "2026-12-10 07:04" in the local zone, or "" for none. */
function exportTime(time: string | null): string {
  const date = time ? new Date(time) : null;
  if (!date || Number.isNaN(date.getTime())) return "";
  const two = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())} ${two(date.getHours())}:${two(date.getMinutes())}`;
}

/**
 * The search's sessions as the text of an Emacs grep buffer, which the
 * search page exports into $EDITOR: a heading line per session, and a line
 * `<file>:<line>:<kind> <time> <text>` per match, all of a session's
 * matches, folded or not. `fileName` names a machine's transcript file for
 * the editor, such as through TRAMP for another machine's.
 */
export function searchExportText(
  query: Omit<SearchQuery, "limit" | "excludeAgent">,
  results: readonly SearchResultJson[],
  fileName: (machine: string, file: string) => string,
  now: Date,
): string {
  const regex = buildSearchRegex(query);
  const how = [
    query.regex ? "regex" : "literal",
    query.word && "whole words",
    `case ${query.case}`,
    `state ${query.state}`,
    `harness ${query.harness}`,
    query.machine === "all" ? "all machines" : `machine ${query.machine}`,
  ].filter(Boolean);
  const lines = [
    "-*- mode: grep -*-",
    exportLine(
      `ama search for ${JSON.stringify(query.q)} (${how.join(", ")}) at ${exportTime(now.toISOString())}`,
    ),
  ];
  let matches = 0;
  for (const r of results) {
    matches += r.matches;
    const count = `${r.matches}${r.matchesMore ? "+" : ""} ${r.matches === 1 && !r.matchesMore ? "match" : "matches"}`;
    lines.push(
      "",
      exportLine(
        [
          r.name,
          r.machine,
          [r.harness, r.model].filter(Boolean).join(" "),
          r.state,
          r.cwd,
          count,
          r.amaLink,
        ]
          .filter(Boolean)
          .join(" · "),
      ),
    );
    for (const s of r.snippets) {
      const where = [s.stint, s.subagent && `subagent ${s.subagent}`]
        .filter(Boolean)
        .join(", ");
      const text = exportLine(
        [
          s.kind,
          s.tool,
          exportTime(s.time),
          where && `(${where})`,
          snippetExcerpt(s, regex),
        ]
          .filter(Boolean)
          .join(" "),
      );
      // A match without its file and line is no line that grep-mode visits.
      lines.push(
        s.file && s.line
          ? `${fileName(r.machine, s.file)}:${s.line}:${text}`
          : `  ${text}`,
      );
    }
  }
  // The tally goes after a form feed: Emacs reads a file's local variables
  // only after its last one, so no text of a transcript can set them.
  lines.push(
    "",
    "\f",
    `${matches} ${matches === 1 ? "match" : "matches"} in ${results.length} ${results.length === 1 ? "session" : "sessions"}`,
  );
  return `${lines.join("\n")}\n`;
}
