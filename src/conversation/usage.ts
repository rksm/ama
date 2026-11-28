// The model calls of every Claude Code and Codex transcript on a machine,
// for the seed of the quota's history (BRIEF.org, "The forecast"): when
// each call came, its model, and its tokens. It reads the harnesses'
// default folders, so it counts the conversations that ama did not start
// too, such as Herdr's. The model's lines of Claude Code's transcripts are
// too many to send, more than a GB on storm for 5 weeks, so a script on the
// machine cuts each call down to these numbers; Codex's token counts are
// few, and its parser reads them.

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
  /** The conversation's ID: Claude Code's session, also for a subagent's transcript, or Codex's thread. */
  conversation: string;
  at: number;
  model: string;
  input: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
}

/**
 * The Claude Code calls, from `grep -H` lines of the form PATH:LINE. A
 * message's model and ID lead its object, its usage follows its content,
 * and the line's timestamp comes near its end. A message spans a line per
 * part with the same usage, so only its last line counts. It prints the
 * session's ID, the folder's name after the project's, the time, the model,
 * and the fresh, cache-read, cache-written, and output tokens, tab-separated.
 * POSIX awk, for the Macs.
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
  p = index($0, ":"); path = substr($0, 1, p - 1); line = substr($0, p + 1)
  message = after(line, "\\"message\\":{")
  id = upto(after(message, "\\"id\\":\\""), "\\"")
  if (id == "") next
  n = split(path, part, "/"); session = ""
  for (k = 1; k < n - 1; k++) if (part[k] == "projects") { session = part[k + 2]; break }
  sub(/[.]jsonl$/, "", session)
  u = upto(last(line, "\\"usage\\":{"), "}")
  record = session "\\t" upto(last(line, "\\"timestamp\\":\\""), "\\"") "\\t" upto(after(message, "\\"model\\":\\""), "\\"") "\\t" count(u, "input_tokens") "\\t" count(u, "cache_read_input_tokens") "\\t" count(u, "cache_creation_input_tokens") "\\t" count(u, "output_tokens")
  if (id != held_id && held != "") print held
  held = record; held_id = id
}
END { if (held != "") print held }`;

/** The line between the Claude Code calls and Codex's lines in the script's output. */
const CODEX_MARK = "--- codex";

/**
 * The calls of the transcripts that changed in the last `days` days on a
 * machine, in the harnesses' default folders. A folder that is not there
 * gives none.
 */
export async function readCalls(
  ssh: Ssh,
  days: number,
  signal?: AbortSignal,
  folders = {
    claude: configFolder({ agent: "claude" }),
    codex: configFolder({ agent: "codex" }),
  },
): Promise<Call[]> {
  const since = `-mtime -${Math.ceil(days) + 1}`;
  const text = await runScript(
    `claude=${folders.claude}/projects
codex=${folders.codex}/sessions
[ ! -d "$claude" ] || find "$claude" -name '*.jsonl' ${since} -exec env LC_ALL=C grep -a -H -F ${shellQuote('"type":"assistant"')} {} + | LC_ALL=C awk ${shellQuote(CLAUDE_CALLS)}
echo ${shellQuote(CODEX_MARK)}
[ ! -d "$codex" ] || find "$codex" -name 'rollout-*.jsonl' ${since} -exec env LC_ALL=C grep -a -H -F -e ${shellQuote('"type":"token_count"')} -e ${shellQuote('"type":"turn_context"')} {} + | LC_ALL=C cut -b 1-${LINE_BYTES}
exit 0`,
    ssh,
    signal,
    "reading the transcripts' token counts",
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
    const [conversation, time, model, ...counts] = line.split("\t");
    const [input, cacheRead, cacheWrite, output] = counts.map(Number);
    const at = Date.parse(time ?? "");
    // An API error's message names the model <synthetic> and no tokens.
    if (!conversation || !model || model.startsWith("<") || !(at > 0)) continue;
    calls.push({
      harness: "claude",
      conversation,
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
    byFile.set(file, [...(byFile.get(file) ?? []), line.slice(p + 1)]);
  }
  const calls: Call[] = [];
  for (const [file, lines] of byFile) {
    // rollout-<time>-<thread ID>.jsonl
    const conversation = file.slice(-42, -6);
    let model = "";
    for (const item of parseLines(lines.join("\n"), "codex")) {
      if (item.kind === "model") model = item.model;
      if (item.kind !== "usage" || !item.spent || !model) continue;
      const at = Date.parse(item.time ?? "");
      if (!(at > 0)) continue;
      const { input, cacheRead, cacheWrite, output } = item.spent;
      calls.push({
        harness: "codex",
        conversation,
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
