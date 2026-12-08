// The model calls of every Claude Code and Codex transcript on a machine,
// for the seed of the quota's history (BRIEF.org, "The forecast"): when
// each call came, its model, and its tokens. It reads the harnesses'
// default folders, so it counts the conversations that ama did not start
// too, such as Herdr's, and the routines' Claude Code folder. The model's lines of Claude Code's transcripts are
// too many to send, more than a GB on storm for 5 weeks, so a script on the
// machine cuts each call down to these numbers. Codex's token counts go to
// its parser, cut down to the last call's counts: on agent-1 they held
// 107 MB for 5 weeks, mostly totals and rate limits.

import { ROUTINE_DIRS } from "../runner/profiles.ts";
import {
  configFolder,
  LINE_BYTES,
  parseLines,
  runScript,
  type Ssh,
  shellQuote,
} from "./read.ts";

export interface Call {
  harness: "claude" | "codex";
  at: number;
  model: string;
  input: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
}

/**
 * The Claude Code calls, from the model's lines. A message's model and ID
 * lead its object, its usage follows its content, and the line's timestamp
 * comes near its end. A message spans a line per part with the same usage,
 * so only its last line counts. It prints the time, the model, and the
 * fresh, cache-read, cache-written, and output tokens, tab-separated. POSIX
 * awk, for the Macs.
 */
const CLAUDE_CALLS = `
function after(s, key,   i) { i = index(s, key); return i ? substr(s, i + length(key)) : "" }
function upto(s, stop,   i) { i = index(s, stop); return i ? substr(s, 1, i - 1) : s }
function last(s, key,   i, rest) {
  rest = ""
  while ((i = index(s, key)) > 0) { s = substr(s, i + length(key)); rest = s }
  return rest
}
function count(u, key,   v) { v = after(u, "\\"" key "\\":"); return v == "" ? 0 : v + 0 }
{
  message = after($0, "\\"message\\":{")
  id = upto(after(message, "\\"id\\":\\""), "\\"")
  if (id == "") next
  u = upto(last($0, "\\"usage\\":{"), "}")
  record = upto(last($0, "\\"timestamp\\":\\""), "\\"") "\\t" upto(after(message, "\\"model\\":\\""), "\\"") "\\t" count(u, "input_tokens") "\\t" count(u, "cache_read_input_tokens") "\\t" count(u, "cache_creation_input_tokens") "\\t" count(u, "output_tokens")
  if (id != held_id && held != "") print held
  held = record; held_id = id
}
END { if (held != "") print held }`;

/**
 * Codex's token counts, from `grep -H` lines of the form PATH:LINE, cut
 * down to the time and the last call's counts, still a line that Codex's
 * parser reads. The turn contexts, which name the model, stay whole.
 */
const CODEX_COUNTS = String.raw`s/^([^:]*:)[{]"timestamp":"([^"]*)".*"last_token_usage":([{][^}]*[}]).*/\1{"timestamp":"\2","type":"event_msg","payload":{"type":"token_count","info":{"last_token_usage":\3}}}/`;

/** The line between the Claude Code calls and Codex's lines in the script's output. */
const CODEX_MARK = "--- codex";

/** How long the read of a machine may take: on 2026-11-28 storm took 4 s, and agent-1 more than 30 s before Codex's counts were cut. */
const READ_MS = 5 * 60_000;

/**
 * The folder of a lean profile of the routines (src/runner/profiles.ts) in
 * ama's state folder on the machine, as stateDir finds it.
 */
const lean = (dir: string) =>
  `"\${AMA_STATE_DIR:-$HOME/.local/state/all-my-agents}"/${dir}`;

/**
 * The calls of the transcripts that changed in the last `days` days on a
 * machine, in the harnesses' default folders and the folders of the
 * routines' lean profiles. A folder that is not there gives none.
 */
export async function readCalls(
  ssh: Ssh,
  days: number,
  signal?: AbortSignal,
  folders = {
    claude: [configFolder({ agent: "claude" }), lean(ROUTINE_DIRS.claude)],
    codex: [configFolder({ agent: "codex" }), lean(ROUTINE_DIRS.codex)],
  },
): Promise<Call[]> {
  const since = `-mtime -${Math.ceil(days) + 1}`;
  const text = await runScript(
    `claude_lines() { [ ! -d "$1/projects" ] || find "$1/projects" -name '*.jsonl' ${since} -exec env LC_ALL=C grep -a -h -F ${shellQuote('"type":"assistant"')} {} +; }
codex_lines() { [ ! -d "$1/sessions" ] || find "$1/sessions" -name 'rollout-*.jsonl' ${since} -exec env LC_ALL=C grep -a -H -F -e ${shellQuote('"type":"token_count"')} -e ${shellQuote('"type":"turn_context"')} {} + | LC_ALL=C sed -E ${shellQuote(CODEX_COUNTS)} | LC_ALL=C cut -b 1-${LINE_BYTES}; }
{ ${folders.claude.map((folder) => `claude_lines ${folder};`).join(" ")} } | LC_ALL=C awk ${shellQuote(CLAUDE_CALLS)}
echo ${shellQuote(CODEX_MARK)}
${folders.codex.map((folder) => `codex_lines ${folder}`).join("\n")}
exit 0`,
    ssh,
    signal,
    "reading the transcripts' token counts",
    READ_MS,
  );
  if (!text) return [];
  const mark = text.indexOf(`${CODEX_MARK}\n`);
  const claude = text.slice(0, Math.max(0, mark));
  const codex = mark < 0 ? "" : text.slice(mark + CODEX_MARK.length + 1);
  return [...claudeCalls(claude), ...codexCalls(codex)];
}

function claudeCalls(text: string): Call[] {
  const calls: Call[] = [];
  for (const line of text.split("\n")) {
    const [time, model, ...counts] = line.split("\t");
    const [input, cacheRead, cacheWrite, output] = counts.map(Number);
    const at = Date.parse(time ?? "");
    // An API error's message names the model <synthetic> and no tokens.
    if (!model || model.startsWith("<") || !(at > 0)) continue;
    calls.push({
      harness: "claude",
      at,
      model,
      input: input || 0,
      cacheRead: cacheRead || 0,
      cacheWrite: cacheWrite || 0,
      output: output || 0,
    });
  }
  return calls;
}

/** Codex's calls, from `grep -H` lines: a rollout's token counts, each with the model that its turn context named last. */
function codexCalls(text: string): Call[] {
  const byFile = new Map<string, string[]>();
  for (const line of text.split("\n")) {
    const p = line.indexOf(":{");
    if (p < 0) continue;
    const file = line.slice(0, p);
    const lines = byFile.get(file) ?? [];
    if (!lines.length) byFile.set(file, lines);
    lines.push(line.slice(p + 1));
  }
  const calls: Call[] = [];
  for (const lines of byFile.values()) {
    let model = "";
    for (const item of parseLines(lines.join("\n"), "codex")) {
      if (item.kind === "model") model = item.model;
      if (item.kind !== "usage" || !item.spent || !model) continue;
      const at = Date.parse(item.time ?? "");
      if (!(at > 0)) continue;
      const { input, cacheRead, cacheWrite, output } = item.spent;
      calls.push({
        harness: "codex",
        at,
        model,
        input,
        cacheRead,
        cacheWrite,
        output,
      });
    }
  }
  return calls;
}
