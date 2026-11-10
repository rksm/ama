// The prompts sent on one machine, in every harness, newest first, for the
// prompt box's search (C-r). See BRIEF.org, "Agent actions". Each harness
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
//
// As the transcript lookup, the read ignores CLAUDE_CONFIG_DIR, CODEX_HOME,
// PI_CODING_AGENT_DIR, and GROK_HOME.

import type { Item } from "./entries.ts";
import { grokItems } from "./grok.ts";
import { piItems } from "./pi.ts";
import { LINE_BYTES, runScript, type Ssh } from "./read.ts";

/** A prompt that the search lists. The page imports this type. */
export interface PastPrompt {
  text: string;
  /** When it was sent, in ms since the epoch. */
  time: number;
  harness: "claude" | "codex" | "pi" | "grok";
  /** The agent's working folder, or null when the record does not say. */
  folder: string | null;
}

// A session file of Pi or Grok can hold images in its user messages, so
// those lines leave the machine cut, and a cut line does not parse.
const SCRIPT = `cd || exit 1
grep -a -H '' .claude/history.jsonl .claude/paste-cache/*.txt .codex/history.jsonl 2>/dev/null
grep -a -H -r -m 1 -o --include='rollout-*.jsonl' '"cwd":"[^"]*"' .codex/sessions .codex/archived_sessions 2>/dev/null
grep -a -H -e '"type":"session"' -e '"role":"user"' .pi/agent/sessions/*/*.jsonl 2>/dev/null | LC_ALL=C cut -b 1-${LINE_BYTES}
grep -a -H -F '"sessionUpdate":"user_message_chunk"' .grok/sessions/*/*/updates.jsonl 2>/dev/null | LC_ALL=C cut -b 1-${LINE_BYTES}
true`;

/**
 * The prompts sent in `folder` or below it, or with `folder` null in any
 * folder, newest first. A text sent again lists once, at its newest time.
 */
export async function readPromptHistory(
  folder: string | null,
  ssh: Ssh,
  signal?: AbortSignal,
): Promise<PastPrompt[]> {
  const output = await runScript(
    SCRIPT,
    ssh,
    signal,
    "reading the prompt history",
  );
  // "/p/app" holds "/p/app/sub", but not "/p/app2".
  const inFolder = (p: PastPrompt) =>
    folder === null ||
    p.folder === folder ||
    !!p.folder?.startsWith(folder.endsWith("/") ? folder : `${folder}/`);
  const seen = new Set<string>();
  return parseHistory(output ?? "")
    .filter(inFolder)
    .sort((a, b) => b.time - a.time)
    .filter((p) => !seen.has(p.text) && !!seen.add(p.text));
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

function parseHistory(output: string): PastPrompt[] {
  // The lines of each file, in the script's order.
  const files = new Map<string, string[]>();
  for (const row of output.split("\n")) {
    const colon = row.indexOf(":");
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
    const paste = path.match(/^\.claude\/paste-cache\/(.+)\.txt$/)?.[1];
    if (paste) pastes.set(paste, lines.join("\n"));
    const thread = path.match(ROLLOUT)?.[1];
    const cwd = json<{ cwd?: string }>(`{${lines[0]}}`)?.cwd;
    if (thread && cwd) threads.set(thread, cwd);
  }

  const prompts: PastPrompt[] = [];
  const add = (
    harness: PastPrompt["harness"],
    text: unknown,
    time: unknown,
    folder: string | null | undefined,
  ) => {
    if (typeof text !== "string" || !text.trim()) return;
    const ms = typeof time === "number" ? time : 0;
    prompts.push({
      text: text.trim(),
      time: ms,
      harness,
      folder: folder ?? null,
    });
  };
  // The prompts of a Pi or Grok session line, as its parser reads it.
  const promptsOf = (
    harness: PastPrompt["harness"],
    items: (line: unknown, previous: unknown) => Item[],
    line: unknown,
    folder: string | null,
  ) => {
    try {
      for (const item of items(line, undefined))
        if (item.kind === "prompt")
          add(harness, item.text, Date.parse(item.time ?? ""), folder);
    } catch {
      // the parsers trust the field types, and this line's were wrong
    }
  };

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
    }
  }
  return prompts;
}
