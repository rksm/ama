// The prompts sent on one machine, in every harness, newest first, for the
// prompt box's search (M-r). See BRIEF.org, "Agent actions". Each harness
// keeps its own record, and one script on the machine prints them all, each
// line as grep prints it: "<path>:<line>".
//
// - Claude Code writes each prompt to ~/.claude/history.jsonl, with its
//   folder. A long paste shows there as "[Pasted text #1 +34 lines]", and
//   its text sits in the line or in ~/.claude/paste-cache/<hash>.txt.
// - Codex writes each prompt to ~/.codex/history.jsonl, with its thread's
//   ID. The rollout's file name holds the ID, and its first line the folder.
// - Pi and Grok keep no such file. The script greps the user messages out of
//   their session files, and their transcript parsers read them. Pi names
//   the folder in each file's first line, Grok in its session folder's name.
// - A runner's agent writes no history file either: neither Claude's SDK nor
//   Codex's app-server does. So the script scans the prompt lines out of the
//   transcripts of the machine's runner agents, batched per harness (with rg
//   when available, else grep), in the config folder of each agent's profile,
//   and the record names the folder. The search reads Antigravity's prompts
//   only from the runner agents' transcripts, not from agy in a terminal.
//
// These files sit in the default config folders: the read ignores
// CLAUDE_CONFIG_DIR, CODEX_HOME, PI_CODING_AGENT_DIR, and GROK_HOME of a
// terminal's agent. A prompt that several files hold lists once.

import { antigravityItems } from "./antigravity.ts";
import { claudeItems } from "./claude.ts";
import { codexItems } from "./codex.ts";
import { type Item, withoutView } from "./entries.ts";
import { grokItems } from "./grok.ts";
import { piItems } from "./pi.ts";
import {
  type ConversationRef,
  LINE_BYTES,
  runScript,
  type Ssh,
  shellQuote,
  transcriptPaths,
} from "./read.ts";

/** A prompt that the search lists. The page imports this type. */
export interface PastPrompt {
  text: string;
  /** When it was sent, in ms since the epoch. */
  time: number;
  harness: "claude" | "codex" | "pi" | "grok" | "antigravity";
  /** The agent's working folder, or null when the record does not say. */
  folder: string | null;
}

/** A runner's agent: its conversation, with its config folder, and its working folder. */
export interface RunnerConversation {
  conversation?: ConversationRef | null;
  cwd?: string;
  /**
   * Stable cache key for a closed runner whose transcript no longer changes.
   * Absent for open runners, which are always read live.
   */
  cacheKey?: string;
}

/**
 * The lines of each harness's transcript that can hold a prompt, and its
 * parser. Claude's tool results are user lines too, which the script drops
 * by their "tool_use_id".
 */
const RUNNER_PROMPTS: Record<
  string,
  {
    harness: PastPrompt["harness"];
    lines: string[];
    items: (line: unknown, previous: unknown) => Item[];
  }
> = {
  claude: {
    harness: "claude",
    lines: ['"type":"user"'],
    items: claudeItems,
  },
  codex: {
    harness: "codex",
    lines: ['"type":"user_message"', '"type":"UserMessage"'],
    items: codexItems,
  },
  pi: { harness: "pi", lines: ['"role":"user"'], items: piItems },
  antigravity: {
    harness: "antigravity",
    lines: ['"type":"USER_INPUT"'],
    items: antigravityItems,
  },
};

/** How many path globs each shell `for` loop expands at a time. */
const PATH_CHUNK = 50;

/**
 * The script lines that print the prompt lines of the runner agents'
 * transcripts, batched per harness as "<path>:<line>". A Codex ID names all
 * files of the thread, so a rewound thread keeps its older prompts.
 */
function runnerScript(runners: RunnerConversation[]): string {
  const byHarness = new Map<string, string[]>();
  for (const { conversation: session } of runners) {
    const prompts = session && RUNNER_PROMPTS[session.agent];
    const paths = prompts ? transcriptPaths(session) : [];
    if (!prompts || !paths.length) continue;
    const list = byHarness.get(session.agent) ?? [];
    list.push(...paths);
    byHarness.set(session.agent, list);
  }
  if (byHarness.size === 0) return "";
  const lines = ["has_rg=0", "command -v rg >/dev/null 2>&1 && has_rg=1"];
  for (const [harness, rawPaths] of byHarness) {
    const prompts = RUNNER_PROMPTS[harness];
    if (!prompts) continue;
    const paths = [...new Set(rawPaths)];
    const loops: string[] = [];
    for (let i = 0; i < paths.length; i += PATH_CHUNK) {
      loops.push(
        `for f in ${paths.slice(i, i + PATH_CHUNK).join(" ")}; do [ -f "$f" ] && printf '%s\\0' "$f"; done`,
      );
    }
    const patterns = prompts.lines.map((p) => `-e ${shellQuote(p)}`).join(" ");
    // `[ $# -gt 1 ]`: GNU xargs invokes sh with no file args on empty stdin.
    const scan = shellQuote(
      `[ $# -gt 1 ] || exit 0
if [ "$1" = 1 ]; then
  shift
  rg --no-config --no-ignore --hidden --color=never --no-heading -N -a -H -F -j 4 ${patterns} -- "$@" 2>/dev/null
else
  shift
  LC_ALL=C grep -a -H -F ${patterns} -- "$@" 2>/dev/null
fi`,
    );
    const exclude =
      harness === "claude" ? ` | LC_ALL=C grep -a -v -F '"tool_use_id"'` : "";
    lines.push(
      `{ ${loops.join("; ")}; } | xargs -0 sh -c ${scan} _ "$has_rg"${exclude} | LC_ALL=C cut -b 1-${LINE_BYTES}`,
    );
  }
  return lines.join("\n");
}

// A session file of Pi or Grok can hold images in its user messages, so
// those lines leave the machine cut, and a cut line does not parse.
const SCRIPT = `cd || exit 1
grep -a -H '' .claude/history.jsonl .claude/paste-cache/*.txt .codex/history.jsonl 2>/dev/null
grep -a -H -r -m 1 -o --include='rollout-*.jsonl' '"cwd":"[^"]*"' .codex/sessions .codex/archived_sessions 2>/dev/null
grep -a -H -e '"type":"session"' -e '"role":"user"' .pi/agent/sessions/*/*.jsonl 2>/dev/null | LC_ALL=C cut -b 1-${LINE_BYTES}
grep -a -H -F '"sessionUpdate":"user_message_chunk"' .grok/sessions/*/*/updates.jsonl 2>/dev/null | LC_ALL=C cut -b 1-${LINE_BYTES}`;

/** "/p/app" holds "/p/app/sub", but not "/p/app2". */
function inFolder(
  cwd: string | null | undefined,
  folder: string | null,
): boolean {
  return (
    folder === null ||
    cwd === folder ||
    !!cwd?.startsWith(folder.endsWith("/") ? folder : `${folder}/`)
  );
}

/** What the `prompt-history` query returns from a machine. */
export interface PromptHistoryAnswer {
  /** Prompts from history files and open runners, filtered by folder, newest first, each text once. */
  prompts: PastPrompt[];
  /** Prompts per closed runner cacheKey (for misses that named a cacheKey), each text once. */
  cached: Record<string, PastPrompt[]>;
}

/** Splits the runners in `folder` into already-cached prompts and runners still to scan. */
export function splitRunnerCache(
  runners: RunnerConversation[],
  folder: string | null,
  cache?: Map<string, PastPrompt[]>,
): { cached: PastPrompt[]; misses: RunnerConversation[] } {
  const wanted = runners.filter((r) => inFolder(r.cwd, folder));
  const cached: PastPrompt[] = [];
  const misses: RunnerConversation[] = [];
  for (const runner of wanted) {
    const hit = runner.cacheKey ? cache?.get(runner.cacheKey) : undefined;
    if (hit) cached.push(...hit);
    else misses.push(runner);
  }
  return { cached, misses };
}

/** Filters prompts to `folder`, orders newest first, and keeps each text once. */
function dedupPrompts(
  prompts: PastPrompt[],
  folder: string | null,
): PastPrompt[] {
  const seen = new Set<string>();
  return prompts
    .filter((p) => inFolder(p.folder, folder))
    .sort((a, b) => b.time - a.time)
    .filter((p) => !seen.has(p.text) && !!seen.add(p.text));
}

/** Updates `cache` with `answer.cached` and merges all prompts newest first. */
export function mergePromptHistory(
  folder: string | null,
  answer: PromptHistoryAnswer,
  cached: PastPrompt[],
  cache?: Map<string, PastPrompt[]>,
): PastPrompt[] {
  if (cache) {
    for (const [key, list] of Object.entries(answer.cached))
      cache.set(key, list);
  }
  return dedupPrompts(
    [...answer.prompts, ...Object.values(answer.cached).flat(), ...cached],
    folder,
  );
}

/**
 * Runs the history read on a machine for `folder` and `misses`, returning
 * deduplicated uncached prompts and per-`cacheKey` lists for closed runners.
 */
export async function readPromptHistoryParts(
  folder: string | null,
  ssh: Ssh,
  signal?: AbortSignal,
  misses: RunnerConversation[] = [],
  collectCache = true,
): Promise<PromptHistoryAnswer> {
  const runnersPart = runnerScript(misses);
  const output = await runScript(
    runnersPart ? `${SCRIPT}\n${runnersPart}\ntrue` : `${SCRIPT}\ntrue`,
    ssh,
    signal,
    "reading the prompt history",
  );
  if (output === null) return { prompts: [], cached: {} };
  const collected = collectCache ? new Map<string, PastPrompt[]>() : undefined;
  if (collected) {
    for (const runner of misses) {
      if (runner.cacheKey) collected.set(runner.cacheKey, []);
    }
  }
  const own = parseHistory(output, misses, collected);
  const cached: Record<string, PastPrompt[]> = {};
  if (collected) {
    for (const [key, list] of collected)
      cached[key] = dedupPrompts(list, folder);
  }
  return { prompts: dedupPrompts(own, folder), cached };
}

/**
 * The prompts sent in `folder` or below it, or with `folder` null in any
 * folder, newest first, also those of the machine's `runners`. A text sent
 * again lists once, at its newest time. Closed runners with a `cacheKey` reuse
 * and populate `cache` when provided.
 */
export async function readPromptHistory(
  folder: string | null,
  ssh: Ssh,
  signal?: AbortSignal,
  runners: RunnerConversation[] = [],
  cache?: Map<string, PastPrompt[]>,
): Promise<PastPrompt[]> {
  const { cached, misses } = splitRunnerCache(runners, folder, cache);
  const answer = await readPromptHistoryParts(
    folder,
    ssh,
    signal,
    misses,
    Boolean(cache),
  );
  return mergePromptHistory(folder, answer, cached, cache);
}

type ClaudeLine = {
  display?: string;
  /** ms since the epoch. */
  timestamp?: number;
  project?: string;
  pastedContents?: Record<string, { content?: string; contentHash?: string }>;
};

type CodexLine = { session_id?: string; ts?: number; text?: string };

/** Claude's mark of a paste in its history. Older lines leave out the count. */
const PASTE = /\[Pasted text #(\d+)(?: \+\d+ lines)?\]/g;

/** A Codex rollout's file name starts with its time and its thread's ID. */
const ROLLOUT = /\/rollout-[\dT-]{19}-([0-9a-f-]{36})/;

/** An Antigravity transcript's path holds its session ID under brain/. */
const ANTIGRAVITY =
  /\/brain\/([^/]+)\/\.system_generated\/logs\/transcript_full\.jsonl$/;

type RunnerEntry = {
  runner: RunnerConversation;
  harness: PastPrompt["harness"];
  items: (line: unknown, previous: unknown) => Item[];
  configPrefix: string | null;
};

/** Indexes runners so each absolute transcript path maps back to its runner(s). */
function runnerMatcher(
  runners: RunnerConversation[],
): (path: string) => RunnerEntry[] {
  const byPath = new Map<string, RunnerEntry[]>();
  const claudeById = new Map<string, RunnerEntry[]>();
  const codexById = new Map<string, RunnerEntry[]>();
  const piById = new Map<string, RunnerEntry[]>();
  const antigravityById = new Map<string, RunnerEntry[]>();
  const push = (
    map: Map<string, RunnerEntry[]>,
    key: string,
    entry: RunnerEntry,
  ) => {
    const list = map.get(key) ?? [];
    list.push(entry);
    map.set(key, list);
  };
  for (const runner of runners) {
    const session = runner.conversation;
    const prompts = session && RUNNER_PROMPTS[session.agent];
    if (!session || !prompts) continue;
    const dir = session.configDir;
    const entry: RunnerEntry = {
      runner,
      harness: prompts.harness,
      items: prompts.items,
      configPrefix: dir?.startsWith("/")
        ? dir.endsWith("/")
          ? dir
          : `${dir}/`
        : null,
    };
    if (session.kind === "path") {
      push(byPath, session.value, entry);
    } else if (session.agent === "claude") {
      push(claudeById, session.value, entry);
    } else if (session.agent === "codex") {
      push(codexById, session.value, entry);
    } else if (session.agent === "pi") {
      push(piById, session.value, entry);
    } else if (session.agent === "antigravity") {
      push(antigravityById, session.value, entry);
    }
  }
  const keep = (path: string, list: RunnerEntry[] | undefined) =>
    list?.filter(
      (m) => m.configPrefix === null || path.startsWith(m.configPrefix),
    ) ?? [];
  return (path: string): RunnerEntry[] => {
    const found: RunnerEntry[] = [...(byPath.get(path) ?? [])];
    const agy = path.match(ANTIGRAVITY)?.[1];
    if (agy) found.push(...keep(path, antigravityById.get(agy)));
    const base = path.slice(path.lastIndexOf("/") + 1);
    if (base.endsWith(".jsonl")) {
      const stem = base.slice(0, -".jsonl".length);
      found.push(...keep(path, claudeById.get(stem)));
      const us = stem.lastIndexOf("_");
      if (us >= 0) found.push(...keep(path, piById.get(stem.slice(us + 1))));
      if (base.startsWith("rollout-") && codexById.size > 0) {
        const tid = path.match(ROLLOUT)?.[1];
        if (tid) {
          found.push(...keep(path, codexById.get(tid)));
        } else {
          for (const [id, list] of codexById) {
            if (stem.endsWith(`-${id}`) || stem.includes(`-${id}_`)) {
              found.push(...keep(path, list));
            }
          }
        }
      }
    }
    return found;
  };
}

function parseHistory(
  output: string,
  runners: RunnerConversation[],
  collected?: Map<string, PastPrompt[]>,
): PastPrompt[] {
  // The lines of each file, in the script's order. Runner paths are absolute
  // and their lines are JSON objects, so `:{` handles colons in folder names.
  const files = new Map<string, string[]>();
  for (const row of output.split("\n")) {
    const colon = row.startsWith("/")
      ? (() => {
          const jsonAt = row.indexOf(":{");
          return jsonAt >= 0 ? jsonAt : row.indexOf(":");
        })()
      : row.indexOf(":");
    if (colon < 0) continue;
    const path = row.slice(0, colon);
    const lines = files.get(path) ?? [];
    lines.push(row.slice(colon + 1));
    files.set(path, lines);
  }
  const json = <T>(line: string): T | null => {
    try {
      return JSON.parse(line);
    } catch {
      return null; // such as a cut line, or one that is still being written
    }
  };
  const pastes = new Map<string, string>();
  const threads = new Map<string, string>();
  for (const [path, lines] of files) {
    if (path.startsWith("/")) continue;
    const paste = path.match(/^\.claude\/paste-cache\/(.+)\.txt$/)?.[1];
    if (paste) pastes.set(paste, lines.join("\n"));
    const thread = path.match(ROLLOUT)?.[1];
    if (thread) {
      const cwd = json<{ cwd?: string }>(`{${lines[0]}}`)?.cwd;
      if (cwd) threads.set(thread, cwd);
    }
  }

  const prompts: PastPrompt[] = [];
  const add = (
    harness: PastPrompt["harness"],
    text: unknown,
    time: unknown,
    folder: string | null | undefined,
    bucket?: PastPrompt[],
  ) => {
    if (typeof text !== "string" || !text.trim()) return;
    const ms = typeof time === "number" ? time : 0;
    const prompt: PastPrompt = {
      text: text.trim(),
      time: ms,
      harness,
      folder: folder ?? null,
    };
    if (bucket) bucket.push(prompt);
    else prompts.push(prompt);
  };
  // The prompts of a transcript line, as its parser reads it.
  const promptsOf = (
    harness: PastPrompt["harness"],
    items: (line: unknown, previous: unknown) => Item[],
    line: unknown,
    folder: string | null,
    bucket?: PastPrompt[],
  ) => {
    try {
      for (const item of withoutView(items(line, undefined)))
        if (item.kind === "prompt")
          add(harness, item.text, Date.parse(item.time ?? ""), folder, bucket);
    } catch {
      // the parsers trust the field types, and this line's were wrong
    }
  };
  const matchRunner = runnerMatcher(runners);

  for (const [path, lines] of files) {
    if (path === ".claude/history.jsonl") {
      for (const line of lines) {
        const l = json<ClaudeLine>(line);
        const text = l?.display?.replace(PASTE, (mark, n: string) => {
          const paste = l.pastedContents?.[n];
          return paste?.content ?? pastes.get(paste?.contentHash ?? "") ?? mark;
        });
        add("claude", text, l?.timestamp, l?.project);
      }
    } else if (path === ".codex/history.jsonl") {
      for (const line of lines) {
        const l = json<CodexLine>(line);
        const seconds = l?.ts;
        add(
          "codex",
          l?.text,
          typeof seconds === "number" ? seconds * 1000 : 0,
          threads.get(l?.session_id ?? ""),
        );
      }
    } else if (path.startsWith(".pi/")) {
      let folder: string | null = null;
      for (const line of lines) {
        const l = json<{ type?: string; cwd?: string }>(line);
        if (l?.type === "session") folder = l.cwd ?? null;
        else promptsOf("pi", piItems, l, folder);
      }
    } else if (path.startsWith(".grok/")) {
      const name = path.split("/")[2] ?? "";
      let folder: string | null = null;
      try {
        folder = decodeURIComponent(name);
      } catch {}
      for (const line of lines)
        promptsOf("grok", grokItems, json(line), folder);
    } else if (path.startsWith("/")) {
      const matched = matchRunner(path);
      if (!matched.length) continue;
      for (const line of lines) {
        const parsed = json(line);
        if (parsed === null) continue;
        for (const entry of matched) {
          const bucket = entry.runner.cacheKey
            ? collected?.get(entry.runner.cacheKey)
            : undefined;
          promptsOf(
            entry.harness,
            entry.items,
            parsed,
            entry.runner.cwd ?? null,
            bucket,
          );
        }
      }
    }
  }
  return prompts;
}
