// The full-text session search on one machine: what `ama agent search`
// answers (src/runner/commands.ts). It searches the transcripts of every
// harness on the machine, of ama's agents, open and closed, and of the
// sessions that ama did not start, with ripgrep.
//
// The one idea: ripgrep finds the files and lines that hold the query's text,
// and the harness's own parser decides whether a line's shown entries hold
// it. Transcripts are JSON lines, so ripgrep sees the text JSON-escaped, and
// also in keys, system prompts, and context that the page hides. So the
// search runs in two phases:
//
// 1. One `rg --files-with-matches` per harness over its config folders lists
//    the candidate files, which sort newest first.
// 2. One `rg` per candidate, a few at a time, streams its matching lines with
//    their byte offsets. Each line parses with its harness's parser, and only
//    a shown prompt, reply, thinking, or tool run whose text matches the
//    query's JS regex (src/view/search.ts) counts. The walk stops once it
//    found `limit` sessions, checked a number of files, or ran out of time,
//    so a file whose matches are all noise costs one rg and starves nothing.
//
// ripgrep must pass every line that the JS check accepts. So a literal query
// goes to it as its longest piece that JSON never escapes, which every
// encoding holds as is, also JSON inside a JSON string. A regex goes as
// given, and so runs on the raw JSON line (USAGE in src/runner/commands.ts).
//
// A file maps to its session by its path: the ID in its name, or for Pi the
// path itself. The records of the session's agents map each conversation of
// an agent, also the earlier stints of a harness switch, to the agent, so
// all files of one agent fold into one result. An agent's match names its
// block on the conversation page in the page's offsets (src/view/agent-links.ts).

import { readdirSync, realpathSync, statSync } from "node:fs";
import { stat } from "node:fs/promises";
import { basename, dirname, join, resolve, sep } from "node:path";
import { lines } from "../runner/lines.ts";
import type { AgentRecord } from "../runner/record.ts";
import { blockPart } from "../view/agent-links.ts";
import {
  buildSearchRegex,
  isTalk,
  type MachineSearchAnswer,
  type MachineSearchSession,
  type MachineSearchSnippet,
  previewSnippetIndices,
  type SearchCase,
  type SearchHarnessFilter,
  type SearchSnippetKind,
  type SearchStateFilter,
} from "../view/search.ts";
import { readAntigravityCwd } from "./antigravity-store.ts";
import { type OwnPart, readChain } from "./chain.ts";
import { type Item, isShown } from "./entries.ts";
import {
  CLAUDE_FORK,
  CLAUDE_FORK_START,
  CODEX_CHILD_START,
  type ConversationRef,
  LINE_BYTES,
  PARSERS,
  source,
} from "./read.ts";

type Harness = Exclude<SearchHarnessFilter, "all">;
const HARNESSES: readonly Harness[] = [
  "claude",
  "codex",
  "pi",
  "grok",
  "antigravity",
];

/** What the search reads of an agent's record. */
export type SearchRecord = Pick<
  AgentRecord,
  | "id"
  | "name"
  | "harness"
  | "cwd"
  | "model"
  | "parent"
  | "createdAt"
  | "workspace"
  | "conversation"
  | "closed"
>;

export interface SearchOptions {
  query: string;
  regex: boolean;
  word: boolean;
  case: SearchCase;
  state: SearchStateFilter;
  harness: SearchHarnessFilter;
  limit: number;
  /** The ID of an agent whose sessions to leave out. */
  excludeAgent: string | null;
  timeoutMs: number;
  /** More config folders of any harness, such as those of the dashboard's profiles. */
  folders: readonly string[];
  /** The home folder, in which each harness keeps its files by default. */
  home: string;
  /** The records of the machine's session, open and closed. */
  records: readonly SearchRecord[];
}

/** A query that ripgrep refuses, such as a regex that it cannot read. */
export class SearchQueryError extends Error {}

/** Where each harness keeps its transcripts under a config folder, and their file names. */
const LAYOUTS: Record<Harness, { dirs: string[]; globs: string[] }> = {
  // <root>/projects/<project>/<id>.jsonl, and a subagent's
  // <root>/projects/<project>/<id>/subagents/agent-<sub>.jsonl.
  claude: { dirs: ["projects"], globs: ["*.jsonl"] },
  codex: {
    dirs: ["sessions", "archived_sessions"],
    globs: ["rollout-*.jsonl"],
  },
  // A folder given by --folder may hold Codex's or Grok's files too.
  pi: {
    dirs: ["sessions"],
    globs: ["*.jsonl", "!rollout-*.jsonl", "!updates.jsonl"],
  },
  grok: { dirs: ["sessions"], globs: ["updates.jsonl"] },
  // agy's chunks/ and its compact transcript.jsonl repeat the full one.
  antigravity: {
    dirs: [""],
    globs: ["**/brain/*/.system_generated/logs/transcript_full.jsonl"],
  },
};

/** Each harness's config folder in the home folder (DEFAULT_FOLDERS of read.ts). */
const DEFAULT_FOLDERS: Record<Harness, string> = {
  claude: ".claude",
  codex: ".codex",
  pi: ".pi/agent",
  grok: ".grok",
  antigravity: ".gemini",
};

/**
 * Where the second phase stops reading one file: at this many verified
 * matches, or this many matching lines of rg, as of noise. The file then
 * counts "more" matches.
 */
const MAX_MATCHES = 500;
const MAX_RAW_LINES = 5000;
/**
 * The most snippets of one file and of one session: the newest prompts and
 * replies first, and then the newest of the rest, as previewSnippetIndices
 * picks them, so that a run of tool output buries no reply.
 */
const MAX_SNIPPETS = 100;
/** How many candidate files the second phase checks at once. */
const BATCH = 6;
/** The most candidate files that one search checks: at least this, or 5 per session asked for. */
const MIN_CHECKED = 200;
/** How much of a snippet's text shows, around its match. */
const EXCERPT = 240;
/** How much of a file's start and end the names and folders of outside sessions come from. */
const HEAD_BYTES = 256 * 1024;
const TAIL_BYTES = 64 * 1024;
/** ripgrep's threads in the first phase, per harness, so it leaves room for the running agents. */
const THREADS = "3";

/** The agent that a conversation belongs to, and which stint of its chain it is. */
type Owner = { record: SearchRecord; stint: number };

/** The owners of a conversation by its harness and ID, each with the real path of its config folder. */
type Owners = {
  byConversation: Map<string, (Owner & { folder: string })[]>;
  byId: Map<string, SearchRecord>;
};

/** A file that the first phase found. */
type Candidate = {
  file: string;
  harness: Harness;
  /** The config folder that holds it. */
  root: string;
  mtime: number;
  /** The session's ID, or Pi's path: of the parent for a subagent's file. */
  value: string;
  subagent?: string;
  owner?: Owner;
};

/** A session's results as the walk collects them. */
type Found = {
  candidate: Candidate;
  modifiedAt: number;
  matches: number;
  matchesMore: boolean;
  snippets: MachineSearchSnippet[];
};

/** A verified match: a shown entry of a line whose text holds the query. */
type Hit = {
  item: Item;
  /** The line's byte offset and 1-based number in its file, and the entry's place among its shown items. */
  offset: number;
  line: number;
  n: number;
  text: string;
  index: number;
  length: number;
};

export async function searchSessions(
  options: SearchOptions,
): Promise<MachineSearchAnswer> {
  const started = Date.now();
  if (!Bun.which("rg")) throw new Error("rg is not installed on this machine");
  const regex = buildSearchRegex({
    q: options.query,
    regex: options.regex,
    word: options.word,
    case: options.case,
  });
  if (!regex) throw new SearchQueryError("the query is no valid regex");
  const deadline = AbortSignal.timeout(options.timeoutMs);
  const owners = ownerIndex(options.records, options.home);
  const roots = searchRoots(options);
  const pattern = patternArgs(options);
  let partial = false;
  const warnings: string[] = [];

  // Phase 1: the files that hold the text anywhere.
  const listed = await Promise.all(
    [...roots].map(async ([harness, folders]) => {
      const { dirs, globs } = LAYOUTS[harness];
      const paths = folders
        .flatMap((root) => dirs.map((dir) => join(root, dir)))
        .filter(isFolder);
      if (paths.length === 0) return [];
      const run = await rg(
        [
          "--files-with-matches",
          "--null",
          "--threads",
          THREADS,
          ...globs.flatMap((glob) => ["--glob", glob]),
          ...pattern,
          ...paths,
        ],
        deadline,
      );
      if (run.code === 2 && /regex|pcre2/i.test(run.stderr) && !run.stdout)
        throw new SearchQueryError(run.stderr.trim().split("\n")[0]);
      if (run.code === null || run.code === 2) {
        partial = true;
        if (run.code === 2)
          warnings.push(
            `some files could not be read: ${firstLine(run.stderr)}`,
          );
      } else if (run.code > 2) {
        throw new Error(`rg failed (${run.code}): ${firstLine(run.stderr)}`);
      }
      const files = run.stdout.split("\0").filter(Boolean);
      return files.map((file) => ({
        file,
        harness,
        root: folders.find((root) => file.startsWith(root + sep)) ?? "",
      }));
    }),
  );
  const candidates: Candidate[] = [];
  for (const found of listed.flat()) {
    const mtime = (await stat(found.file).catch(() => null))?.mtimeMs;
    const place = mtime === undefined ? null : await locate(found, owners);
    if (!place || mtime === undefined) continue;
    const candidate = { ...found, ...place, mtime };
    if (wanted(candidate.owner, options)) candidates.push(candidate);
  }
  candidates.sort((a, b) => b.mtime - a.mtime);

  // Phase 2: the files whose shown entries hold the text, newest first.
  const sessions = new Map<string, Found>();
  const placers = new Map<string, Placer>();
  const placerOf = (record: SearchRecord): Placer => {
    let placer = placers.get(record.id);
    if (!placer) {
      placer = blockPlacer(record, deadline);
      placers.set(record.id, placer);
    }
    return placer;
  };
  const cap = Math.max(MIN_CHECKED, options.limit * 5);
  let checked = 0;
  while (
    checked < candidates.length &&
    checked < cap &&
    sessions.size < options.limit &&
    !deadline.aborted
  ) {
    const batch = candidates.slice(checked, Math.min(checked + BATCH, cap));
    const results = await Promise.all(
      batch.map((candidate) => {
        const { owner } = candidate;
        const place = owner
          ? (offset: number) =>
              placerOf(owner.record)(owner.stint, candidate, offset)
          : async () => null;
        return checkFile(candidate, regex, pattern, deadline, place);
      }),
    );
    if (deadline.aborted) break;
    checked += batch.length;
    for (const [i, result] of results.entries()) {
      const candidate = batch[i] as Candidate;
      if (!result) continue;
      if (result.error !== null) {
        partial = true;
        warnings.push(`${candidate.file} could not be read: ${result.error}`);
      }
      // Noise to the cap: a real match may lie after it.
      if (result.missed) partial = true;
      if (result.matches === 0) continue;
      const { owner } = candidate;
      const key = owner
        ? `ama:${owner.record.id}`
        : `${candidate.harness}:${candidate.root}:${candidate.value}`;
      const session = sessions.get(key) ?? {
        candidate,
        modifiedAt: 0,
        matches: 0,
        matchesMore: false,
        snippets: [],
      };
      sessions.set(key, session);
      // The main transcript's file names an outside session best.
      if (session.candidate.subagent && !candidate.subagent)
        session.candidate = candidate;
      session.modifiedAt = Math.max(session.modifiedAt, candidate.mtime);
      session.matches += result.matches;
      session.matchesMore ||= result.more;
      // The newest stint has no entry in `earlier`, so it names none.
      const stint =
        owner?.record.conversation?.earlier?.[owner.stint]?.conversation.agent;
      // A file's newest matches first.
      for (const { hit, at } of result.kept.toReversed()) {
        session.snippets.push(
          snippet(hit, at, candidate.file, {
            stint,
            subagent: candidate.subagent,
          }),
        );
      }
    }
  }
  const stopped = checked < candidates.length && sessions.size < options.limit;
  if (stopped) partial = true;
  if (deadline.aborted) warnings.push("the search ran out of time");

  const found = [...sessions.values()]
    .sort((a, b) => b.modifiedAt - a.modifiedAt)
    .slice(0, options.limit);
  const answer: MachineSearchAnswer = {
    sessions: await Promise.all(
      found.map((session) => sessionOf(session, options.home)),
    ),
    unchecked: stopped ? candidates.length - checked : 0,
    partial,
    durationMs: Date.now() - started,
  };
  if (warnings.length) answer.warning = warnings.join("; ");
  return answer;
}

/**
 * Each conversation of each agent under its harness and ID, also each
 * earlier stint's, with the config folder that holds its files: the one
 * that the record names, or the harness's default. A copy of a transcript
 * in another folder, such as a synced one, is no file of the agent.
 */
function ownerIndex(records: readonly SearchRecord[], home: string): Owners {
  const byConversation: Owners["byConversation"] = new Map();
  const byId = new Map<string, SearchRecord>();
  // Oldest first, so a newer record wins a conversation that both name.
  for (const record of records.toSorted((a, b) => a.createdAt - b.createdAt)) {
    byId.set(record.id, record);
    stints(record).forEach((conversation, stint) => {
      const { agent, value, configDir } = conversation;
      if (!isHarness(agent)) return;
      const key = `${agent}\0${value}`;
      const folder = configFolder({ agent, configDir }, home);
      byConversation.set(key, [
        ...(byConversation.get(key) ?? []),
        { record, stint, folder: realPath(folder) ?? folder },
      ]);
    });
  }
  return { byConversation, byId };
}

/** The folder that holds the conversation's files: the record's, or the harness's default. */
function configFolder(
  conversation: { agent: Harness; configDir?: string },
  home: string,
): string {
  const { agent, configDir } = conversation;
  return configDir?.startsWith("/")
    ? configDir
    : join(home, DEFAULT_FOLDERS[agent]);
}

/** The conversations of the record's chain, oldest first: its earlier stints, then its own. */
function stints(record: SearchRecord): ConversationRef[] {
  const conversation = record.conversation;
  if (!conversation) return [];
  const { marker, earlier = [], ...newest } = conversation;
  return [...earlier.map((stint) => stint.conversation), newest];
}

/**
 * The config folders to search, by harness: the defaults in the home folder,
 * the other Claude and Codex folders there, such as ~/.claude-work, the
 * folders that the records name, and those given. Only folders that exist,
 * once each, and none inside another of the same harness.
 */
function searchRoots(options: SearchOptions): Map<Harness, string[]> {
  const { home } = options;
  const found: [Harness, string][] = HARNESSES.map((harness) => [
    harness,
    join(home, DEFAULT_FOLDERS[harness]),
  ]);
  for (const name of readNames(home)) {
    const dir = join(home, name);
    if (name.startsWith(".claude-") && isFolder(join(dir, "projects")))
      found.push(["claude", dir]);
    if (
      name.startsWith(".codex-") &&
      (isFolder(join(dir, "sessions")) ||
        isFolder(join(dir, "archived_sessions")))
    )
      found.push(["codex", dir]);
  }
  for (const record of options.records) {
    for (const { agent, configDir } of stints(record)) {
      if (isHarness(agent) && configDir?.startsWith("/"))
        found.push([agent, configDir]);
    }
  }
  for (const folder of options.folders) {
    const dir = resolve(folder);
    const has = (sub: string) => isFolder(join(dir, sub));
    if (has("projects")) found.push(["claude", dir]);
    if (has("sessions") || has("archived_sessions")) {
      found.push(["codex", dir], ["pi", dir], ["grok", dir]);
    }
    if (has("brain") || has("ama") || has("antigravity-cli"))
      found.push(["antigravity", dir]);
  }
  const roots = new Map<Harness, string[]>();
  const seen = new Set<string>();
  for (const [harness, dir] of found) {
    if (options.harness !== "all" && options.harness !== harness) continue;
    const real = realPath(dir);
    if (!real || seen.has(`${harness}\0${real}`)) continue;
    seen.add(`${harness}\0${real}`);
    roots.set(harness, [...(roots.get(harness) ?? []), resolve(dir)]);
  }
  for (const [harness, dirs] of roots) {
    roots.set(
      harness,
      dirs.filter((dir) => !dirs.some((other) => dir.startsWith(other + sep))),
    );
  }
  return roots;
}

/**
 * ripgrep's flags for the query: a piece of the text as a fixed string
 * (plainPiece), or the regex as given, with the case of the query's JS
 * regex. Whole words are left to the JS regex: in JSON, the "n" of an
 * escaped newline sticks to the word after it.
 */
function patternArgs(options: SearchOptions): string[] {
  const { query } = options;
  const sensitive =
    options.case === "sensitive" ||
    (options.case === "smart" && /[A-Z]/.test(query));
  return [
    "--hidden",
    "--no-ignore",
    "--text",
    "--no-config",
    "--color",
    "never",
    sensitive ? "--case-sensitive" : "--ignore-case",
    ...(options.regex ? ["--engine", "auto"] : ["--fixed-strings"]),
    "--",
    options.regex ? query : plainPiece(query),
  ];
}

/**
 * The longest piece of the text without a quote, a backslash, or a control
 * character, which JSON escapes: a line holds it as is wherever it holds
 * the text, also in JSON inside a JSON string, such as a Codex call's
 * arguments. The JS check then matches the whole text. A text of such
 * characters alone goes JSON-escaped once.
 */
function plainPiece(text: string): string {
  const pieces = text.split(/["\\\p{Cc}]/u);
  const longest = pieces.reduce((a, b) => (b.length > a.length ? b : a));
  return longest || JSON.stringify(text).slice(1, -1);
}

/** Runs ripgrep until it ends or the signal aborts, and returns its exit code, or null after the abort. */
async function rg(
  args: string[],
  signal: AbortSignal,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const proc = Bun.spawn(["rg", ...args], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    signal,
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code: signal.aborted ? null : code, stdout, stderr };
}

/**
 * The session of a file, by its path: its ID, and the subagent's ID for a
 * subagent's file. Codex and Pi name a child's parent in the child's first
 * line, and an Antigravity agent's own data folder names the agent. Null for
 * a file of no transcript that the readers know.
 */
async function locate(
  found: { file: string; harness: Harness; root: string },
  owners: Owners,
): Promise<Pick<Candidate, "value" | "subagent" | "owner"> | null> {
  const { file, harness, root } = found;
  const real = realFile(file);
  const ownerOf = (value: string): Owner | undefined => {
    const owner = owners.byConversation
      .get(`${harness}\0${value}`)
      ?.findLast(({ folder }) => real.startsWith(folder + sep));
    return owner && { record: owner.record, stint: owner.stint };
  };
  const name = basename(file);
  switch (harness) {
    case "claude": {
      const parts = file.slice(join(root, "projects").length + 1).split("/");
      if (parts.length === 2)
        return own(name.slice(0, -".jsonl".length), ownerOf);
      const [, parent, folder, child] = parts;
      if (parts.length !== 4 || folder !== "subagents" || !parent) return null;
      const subagent = child?.match(/^agent-(.+)\.jsonl$/)?.[1];
      return subagent
        ? { value: parent, subagent, owner: ownerOf(parent) }
        : null;
    }
    case "codex": {
      const id = name.match(
        /^rollout-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-([A-Za-z0-9-]+)(?:_[A-Za-z0-9-]+)?\.jsonl$/,
      )?.[1];
      if (!id) return null;
      const owner = ownerOf(id);
      if (owner) return { value: id, owner };
      const parent = jsonField(await head(file, 4096), "parent_thread_id");
      return parent
        ? { value: parent, subagent: id, owner: ownerOf(parent) }
        : { value: id };
    }
    case "pi": {
      const owner = ownerOf(file);
      if (owner) return { value: file, owner };
      const parent = jsonField(await head(file, 4096), "parentSession");
      const subagent = name.slice(name.lastIndexOf("_") + 1, -".jsonl".length);
      return parent
        ? { value: parent, subagent, owner: ownerOf(parent) }
        : { value: file };
    }
    case "grok":
      return own(basename(dirname(file)), ownerOf);
    case "antigravity": {
      const id = file.match(
        /\/brain\/([^/]+)\/\.system_generated\/logs\/transcript_full\.jsonl$/,
      )?.[1];
      if (!id) return null;
      const owner = ownerOf(id);
      if (owner) return { value: id, owner };
      // An agent's own data folder, <gemini>/ama/<agent>, holds only its
      // conversations: its children, and those that it left, which its page
      // does not show.
      const agent = file.match(/\/ama\/([^/]+)\/brain\//)?.[1];
      const record = agent && owners.byId.get(agent);
      if (!record) return { value: id };
      const stint = stints(record).findLastIndex(
        (c) =>
          c.agent === "antigravity" &&
          c.configDir?.endsWith(`/ama/${agent}`) &&
          real.startsWith((realPath(c.configDir) ?? c.configDir) + sep),
      );
      return stint < 0
        ? { value: id }
        : { value: id, subagent: id, owner: { record, stint } };
    }
  }
}

function own(value: string, ownerOf: (value: string) => Owner | undefined) {
  return { value, owner: ownerOf(value) };
}

/** Whether a file of `owner`'s sessions, or of an outside session without one, passes the filters. */
function wanted(owner: Owner | undefined, options: SearchOptions): boolean {
  if (!owner) return options.state === "all" || options.state === "outside";
  if (owner.record.id === options.excludeAgent) return false;
  const open = owner.record.closed === null;
  return (
    options.state === "all" ||
    (options.state === "open" && open) ||
    (options.state === "closed" && !open)
  );
}

/** What one file holds, as the second phase read it. */
type FileResult = {
  /** Its verified matches outside copied history. */
  matches: number;
  /** Those of them that MAX_SNIPPETS keeps, oldest first, with their places. */
  kept: { hit: Hit; at: number | null }[];
  /** The read stopped at a cap, so the file may hold more. */
  more: boolean;
  /** The read stopped at the raw cap before any match: a match may lie after. */
  missed: boolean;
  /** Why rg failed, such as for a file that went away. */
  error: string | null;
};

/**
 * Reads the matching lines of one file as rg prints them, and counts each
 * shown entry that holds the query: after the history that a subagent
 * copied (ownStart), and where `place` puts it on its agent's page, unless
 * a harness switch copied it. Null when the search ran out of time.
 */
async function checkFile(
  candidate: Candidate,
  regex: RegExp,
  pattern: string[],
  signal: AbortSignal,
  place: (offset: number) => Promise<number | null | "copied">,
): Promise<FileResult | null> {
  const { file, harness } = candidate;
  const base = await ownStart(candidate, signal);
  const proc = Bun.spawn(
    [
      "rg",
      "--line-number",
      "--byte-offset",
      "--no-filename",
      "--no-heading",
      // A longer line prints as a note, which no parser reads.
      "--max-columns",
      String(LINE_BYTES),
      ...pattern,
      file,
    ],
    { stdin: "ignore", stdout: "pipe", stderr: "pipe", signal },
  );
  const stderr = new Response(proc.stderr).text();
  const parse = PARSERS[harness];
  const result: FileResult = {
    matches: 0,
    kept: [],
    more: false,
    missed: false,
    error: null,
  };
  let raw = 0;
  read: for await (const row of lines(proc.stdout)) {
    if (++raw > MAX_RAW_LINES) {
      result.more = true;
      result.missed = result.matches === 0;
      break;
    }
    // "<line>:<byte offset>:<text>"
    const fields = /^(\d+):(\d+):/.exec(row);
    if (!fields) continue;
    const line = Number(fields[1]);
    const offset = Number(fields[2]);
    if (line < 1 || offset < base) continue;
    let items: Item[];
    try {
      items =
        parse?.(JSON.parse(row.slice(fields[0].length)), undefined, offset) ??
        [];
    } catch {
      continue; // a line that the agent still writes, or of another shape
    }
    // lessismore: n counts the line's shown items as the parser makes them.
    // A line that starts a rewind gets a rewind entry first on the page, so
    // its blocks' n is one more there. Revisit when such links miss.
    for (const [n, item] of items.filter(isShown).entries()) {
      // The page hides a Codex script once its output came, since other
      // items show what it did. lessismore: a script whose output never
      // came shows on the page, but not here. Revisit when such a script
      // is the only trace that a search should find.
      if ("repeated" in item && item.repeated) continue;
      const text = shownText(item);
      if (text === null) continue;
      // lessismore: a regex that backtracks badly blocks the event loop past
      // the deadline. Revisit when the server's own time limit over SSH
      // does not bound it.
      regex.lastIndex = 0;
      const match = regex.exec(text);
      if (!match) continue;
      const at = await place(offset);
      if (at === "copied") continue;
      const hit = {
        item,
        offset,
        line,
        n,
        text,
        index: match.index,
        length: match[0].length,
      };
      result.kept.push({ hit, at });
      // The hits come oldest first, so dropping the oldest thinking or tool
      // run, or else the oldest hit, keeps what MAX_SNIPPETS says.
      if (result.kept.length > MAX_SNIPPETS) {
        const minor = result.kept.findIndex((h) => !isTalk(kindOf(h.hit.item)));
        result.kept.splice(Math.max(minor, 0), 1);
      }
      if (++result.matches >= MAX_MATCHES) {
        result.more = true;
        break read;
      }
    }
  }
  if (result.more) proc.kill();
  const code = await proc.exited;
  if (signal.aborted) return null;
  if (code === 2 && !result.more) result.error = firstLine(await stderr);
  return result;
}

/**
 * Where a subagent's own conversation starts in its file, after the history
 * that it copied, as subagentBase in read.ts finds it: a Codex child's at
 * its first inter-agent line, and a Claude fork's at its first prompt. 0
 * for any other file.
 */
async function ownStart(
  candidate: Candidate,
  signal: AbortSignal,
): Promise<number> {
  const { file, harness, subagent } = candidate;
  if (subagent === undefined) return 0;
  let start: string | null = null;
  if (harness === "codex") start = CODEX_CHILD_START;
  if (harness === "claude") {
    const meta = await Bun.file(`${file.slice(0, -".jsonl".length)}.meta.json`)
      .text()
      .catch(() => "");
    if (new RegExp(CLAUDE_FORK).test(meta)) start = CLAUDE_FORK_START;
  }
  if (start === null) return 0;
  const run = await rg(
    [
      "--byte-offset",
      "--no-filename",
      "--no-line-number",
      "--max-count",
      "1",
      // Only the offset counts, not the line.
      "--max-columns",
      "1",
      "--text",
      "--no-config",
      "--fixed-strings",
      "--",
      start,
      file,
    ],
    signal,
  );
  const offset = Number(run.stdout.slice(0, run.stdout.indexOf(":")));
  return offset > 0 ? offset : 0;
}

/** The text that the page shows of a prompt, reply, thinking, or tool run, or null for other entries. */
function shownText(item: Item): string | null {
  switch (item.kind) {
    case "prompt":
    case "reply":
    case "thinking":
      return item.text;
    case "call":
      return [item.title, item.input].filter(Boolean).join("\n");
    case "result":
      return [item.output, item.diff].filter(Boolean).join("\n");
    default:
      return null;
  }
}

/** What a shown item counts as in the answer. */
function kindOf(item: Item): SearchSnippetKind {
  return item.kind === "call" || item.kind === "result"
    ? "tool"
    : (item.kind as SearchSnippetKind);
}

/** A hit as the answer shows it: a part of its text around the match, and its block. */
function snippet(
  hit: Hit,
  at: number | null,
  file: string,
  tags: { stint?: string; subagent?: string },
): MachineSearchSnippet {
  const { item } = hit;
  const linked = {
    at: at ?? 0,
    n: hit.n,
    time: item.time,
    ...("id" in item && item.id !== undefined && { id: item.id }),
    ...("text" in item && { text: item.text }),
  };
  const tool = item.kind === "call" ? item.tool : undefined;
  return {
    kind: kindOf(item),
    time: item.time,
    block: at === null ? null : (blockPart(linked) ?? null),
    ...(tool !== undefined && { tool }),
    text: excerpt(hit.text, hit.index, hit.length),
    file,
    line: hit.line,
    ...(tags.stint !== undefined && { stint: tags.stint }),
    ...(tags.subagent !== undefined && { subagent: tags.subagent }),
  };
}

/** Up to EXCERPT characters of `text` around the match at `index`, with whitespace runs as one space. */
function excerpt(text: string, index: number, length: number): string {
  let start = Math.max(0, index - Math.floor((EXCERPT - length) / 3));
  let end = Math.min(text.length, Math.max(start + EXCERPT, index + length));
  // Never cut a character beyond the BMP, such as an emoji, in two.
  const low = (i: number) => (text.charCodeAt(i) & 0xfc00) === 0xdc00;
  if (start > 0 && low(start)) start--;
  if (end < text.length && low(end)) end++;
  const part = text.slice(start, end).replace(/\s+/g, " ").trim();
  return `${start > 0 ? "…" : ""}${part}${end < text.length ? "…" : ""}`;
}

/**
 * Where a byte of one of the agent's files lies on the agent's conversation
 * page: the byte in the page's one transcript, null when unknown, or
 * "copied" for a byte that a harness switch copied into the file before its
 * own part, or that an earlier stint's harness wrote after the switch.
 */
type Placer = (
  stint: number,
  candidate: Candidate,
  offset: number,
) => Promise<number | null | "copied">;

/**
 * The placer of the record's files. A Codex conversation reads as the
 * virtual transcript of its rollout chain, in which each rollout starts
 * after the ones before (source in read.ts). After a harness switch, each
 * stint's own part follows the one before (readChain in chain.ts). A
 * subagent's file, and a conversation that the record does not name, have
 * no place on the agent's page.
 */
function blockPlacer(record: SearchRecord, signal: AbortSignal): Placer {
  const conversations = stints(record);
  const chained = conversations.length > 1 || !!record.conversation?.marker;
  let chain: Promise<OwnPart[] | null> | undefined;
  const rollouts = new Map<number, Promise<Map<string, number> | null>>();
  return async (stint, { file, subagent }, offset) => {
    const conversation = conversations[stint];
    if (subagent !== undefined || !conversation) return null;
    let local = offset;
    if (conversation.agent === "codex") {
      let parts = rollouts.get(stint);
      if (!parts) {
        parts = source({ conversation }, null, signal)
          .then((found) => new Map(found?.parts.map((p) => [p.path, p.start])))
          .catch(() => null);
        rollouts.set(stint, parts);
      }
      const start = (await parts)?.get(file);
      if (start === undefined) return null;
      local = start + offset;
    }
    if (!chained || !record.conversation) return local;
    chain ??= readChain(record.conversation, null, signal).catch(() => null);
    const parts = await chain;
    const part = parts?.[stint];
    if (!parts || !part) return null;
    // An earlier stint ends where its harness ended, also when a resume
    // wrote on after it; the newest one ends with its transcript.
    const last = stint === parts.length - 1;
    if (local < part.start || (!last && local >= part.end)) return "copied";
    return part.at + local - part.start;
  };
}

/** The answer's session of what the walk found. */
async function sessionOf(
  found: Found,
  home: string,
): Promise<MachineSearchSession> {
  const { candidate } = found;
  const newest = found.snippets.toSorted(
    (a, b) =>
      (b.time ? Date.parse(b.time) : 0) - (a.time ? Date.parse(a.time) : 0),
  );
  const snippets = previewSnippetIndices(newest, MAX_SNIPPETS).flatMap(
    (i) => newest[i] ?? [],
  );
  const counts = {
    modifiedAt: found.modifiedAt,
    matches: found.matches,
    ...(found.matchesMore && { matchesMore: true }),
    snippets,
  };
  const record = candidate.owner?.record;
  if (record?.conversation) {
    const { agent, kind, value, configDir } = record.conversation;
    const trail = stints(record).map((c) => c.agent);
    return {
      id: record.id,
      origin: "ama",
      open: record.closed === null,
      parentId: record.parent,
      harness: record.harness,
      name: record.name,
      session: { agent, kind, value, configDir },
      cwd: record.cwd,
      workspace: record.workspace.name,
      model: record.model,
      switched: trail.length > 1 ? trail.join(" → ") : null,
      closedAt: record.closed?.at ?? null,
      file: candidate.file,
      ...counts,
    };
  }
  const { harness, root, value } = candidate;
  // A child's file names the child: its parent's names the session.
  const main = candidate.subagent ? parentFile(candidate) : candidate.file;
  const meta = main
    ? await outsideMeta(main, harness)
    : { cwd: outsideCwd(candidate.file, harness, ""), name: null, model: null };
  const configDir =
    root === join(home, DEFAULT_FOLDERS[harness]) ? undefined : root;
  return {
    id: value,
    origin: "outside",
    harness,
    name: meta.name,
    session: {
      agent: harness,
      kind: harness === "pi" ? "path" : "id",
      value,
      ...(configDir !== undefined && { configDir }),
    },
    cwd: meta.cwd,
    model: meta.model,
    file: main ?? candidate.file,
    ...counts,
  };
}

/**
 * The transcript of an outside subagent's parent, or null when it is gone:
 * Claude's beside the subagents' folder, Pi's that the child names, and
 * Codex's first rollout of the parent's thread.
 */
function parentFile(candidate: Candidate): string | null {
  const { file, harness, root, value } = candidate;
  const exists = (path: string) =>
    statSync(path, { throwIfNoEntry: false })?.isFile() ? path : null;
  switch (harness) {
    case "claude":
      return exists(`${dirname(dirname(file))}.jsonl`);
    case "pi":
      return exists(value);
    case "codex": {
      if (!/^[A-Za-z0-9-]+$/.test(value)) return null;
      const patterns = [
        `sessions/*/*/*/rollout-*-${value}.jsonl`,
        `archived_sessions/rollout-*-${value}.jsonl`,
      ];
      const found = patterns.flatMap((pattern) => [
        ...new Bun.Glob(pattern).scanSync({ cwd: root, absolute: true }),
      ]);
      // The names start with the time, so the first one sorts first.
      return (
        found.toSorted((a, b) => basename(a).localeCompare(basename(b)))[0] ??
        null
      );
    }
    default:
      return null;
  }
}

/**
 * The folder, name, and model of a session that ama did not start, from its
 * file's start and end: Claude's newest title, or else the first prompt.
 */
async function outsideMeta(
  file: string,
  harness: Harness,
): Promise<{
  cwd: string | null;
  name: string | null;
  model: string | null;
}> {
  const parse = PARSERS[harness];
  const first = await head(file, HEAD_BYTES);
  const last = await tail(file, TAIL_BYTES);
  const lines = [
    ...completeLines(first, "head"),
    ...completeLines(last, "tail"),
  ].flatMap((text) => {
    try {
      return [JSON.parse(text) as unknown];
    } catch {
      return [];
    }
  });
  const items = lines.flatMap((line) => {
    try {
      return parse?.(line, undefined) ?? [];
    } catch {
      return [];
    }
  });
  const prompt = items.find((item) => item.kind === "prompt");
  let name = prompt?.kind === "prompt" ? clipName(prompt.text) : null;
  if (harness === "claude") {
    const titled = lines.findLast(
      (line) =>
        (line as { type?: unknown }).type === "custom-title" ||
        (line as { type?: unknown }).type === "ai-title",
    ) as { customTitle?: string; aiTitle?: string } | undefined;
    const title = titled?.customTitle ?? titled?.aiTitle;
    if (title) name = clipName(title);
  }
  let model: string | null = null;
  for (const item of items) {
    if (item.kind === "model") model = item.model;
    if (item.kind === "usage" && item.model) model = item.model;
  }
  return { cwd: outsideCwd(file, harness, first), name, model };
}

/** The session's folder: from its file's start, Grok's folder name, or agy's database. */
function outsideCwd(
  file: string,
  harness: Harness,
  first: string,
): string | null {
  if (harness === "grok") {
    try {
      return decodeURIComponent(basename(dirname(dirname(file))));
    } catch {
      return null;
    }
  }
  if (harness !== "antigravity") return jsonField(first, "cwd");
  // agy keeps the folder in its database, <data>/conversations/<id>.db. The
  // search opens it as an immutable file, which writes nothing, and so
  // reads only a database without a write-ahead log, as of an agy that ran.
  const [data, id] = file.split("/brain/");
  const db = join(data ?? "", "conversations", `${id?.split("/")[0]}.db`);
  if (statSync(`${db}-wal`, { throwIfNoEntry: false })) return null;
  if (!statSync(db, { throwIfNoEntry: false })) return null;
  try {
    return readAntigravityCwd(db, { immutable: true });
  } catch {
    return null;
  }
}

function clipName(text: string): string | null {
  const name = text.replace(/\s+/g, " ").trim();
  if (!name) return null;
  return name.length > 120 ? `${name.slice(0, 119)}…` : name;
}

/** The string value of the first field `key` in `text`, a part of a JSON line, or null. */
function jsonField(text: string, key: string): string | null {
  const found = text.match(
    new RegExp(`"${key}"\\s*:\\s*("(?:[^"\\\\]|\\\\.)*")`),
  )?.[1];
  if (!found) return null;
  try {
    return JSON.parse(found) as string;
  } catch {
    return null;
  }
}

async function head(file: string, bytes: number): Promise<string> {
  return Bun.file(file)
    .slice(0, bytes)
    .text()
    .catch(() => "");
}

async function tail(file: string, bytes: number): Promise<string> {
  const size = (await stat(file).catch(() => null))?.size ?? 0;
  if (size <= HEAD_BYTES) return "";
  return Bun.file(file)
    .slice(Math.max(HEAD_BYTES, size - bytes), size)
    .text()
    .catch(() => "");
}

/** The whole lines of a part of a file: without the cut last line of a head, or the cut first line of a tail. */
function completeLines(text: string, part: "head" | "tail"): string[] {
  const lines = text.split("\n");
  if (part === "tail") lines.shift();
  else lines.pop();
  return lines;
}

function firstLine(text: string): string {
  return text.trim().split("\n")[0] ?? "";
}

function isHarness(agent: string): agent is Harness {
  return (HARNESSES as readonly string[]).includes(agent);
}

function isFolder(path: string): boolean {
  return statSync(path, { throwIfNoEntry: false })?.isDirectory() ?? false;
}

/** The file's real path, or the path itself when it went away. */
function realFile(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

function realPath(path: string): string | null {
  try {
    return isFolder(path) ? realpathSync(path) : null;
  } catch {
    return null;
  }
}

function readNames(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}
