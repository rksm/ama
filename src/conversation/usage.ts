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
 * Keep the fields that Codex's parser needs from each grep -H line
 * (PATH:LINE). Usage can hold nested cache details. Read to the matching
 * brace, skipping escaped characters inside strings. POSIX awk for Macs.
 */
const CODEX_COUNTS = String.raw`
function value(key,   start, i, c, depth, quoted) {
  depth = quoted = 0
  key = "\"" key "\":"
  start = index($0, key)
  if (!start) return "null"
  start += length(key)
  c = substr($0, start, 1)
  if (c != "{" && c != "\"") return "null"
  for (i = start; i <= length($0); i++) {
    c = substr($0, i, 1)
    if (quoted && c == "\\") { i++; continue }
    if (c == "\"") quoted = !quoted
    if (quoted) continue
    if (c == "{") depth++
    if (c == "}") depth--
    if (!depth) return substr($0, start, i - start + 1)
  }
  return "null"
}
function field(key) { return "\"" key "\":" value(key) }
function total(key,   counts) {
  counts = value(key)
  if (!match(counts, /"total_tokens":[0-9]+/)) return ""
  return ",\"" key "\":{" substr(counts, RSTART, RLENGTH) "}"
}
{
  head = substr($0, 1, index($0, ":{")) "{" field("timestamp") ","
  if (/"type":"turn_context"/) {
    print head "\"type\":\"turn_context\",\"payload\":{" field("model") "}}"
  } else if (/"type":"token_usage_record"/) {
    response = field("model") "," field("response_id") "," field("usage")
    print head "\"type\":\"token_usage_record\",\"payload\":{" response total("thread_token_usage") "}}"
  } else {
    info = field("last_token_usage") total("total_token_usage")
    print head "\"type\":\"event_msg\",\"payload\":{\"type\":\"token_count\",\"info\":{" info "}}}"
  }
}`;

/** The line between the Claude Code calls and Codex's lines in the script's output. */
const CODEX_MARK = "--- codex";

/** How long the read of a machine may take: on 2026-11-28 storm took 4 s, and agent-1 more than 30 s before Codex's counts were cut. */
export const CALLS_TIMEOUT_MS = 5 * 60_000;

/** Bucket width for quota-seed token sums (5 minutes). */
export const CALL_BUCKET_MS = 5 * 60_000;

/** Sums model calls by harness, model, and 5-minute interval. */
export function sumCalls(calls: readonly Call[]): Call[] {
  const buckets = new Map<string, Call>();
  for (const call of calls) {
    const at = Math.floor(call.at / CALL_BUCKET_MS) * CALL_BUCKET_MS;
    const key = `${call.harness}\0${call.model}\0${at}`;
    const existing = buckets.get(key);
    if (existing) {
      existing.input += call.input;
      existing.cacheRead += call.cacheRead;
      existing.cacheWrite += call.cacheWrite;
      existing.output += call.output;
    } else {
      buckets.set(key, {
        harness: call.harness,
        at,
        model: call.model,
        input: call.input,
        cacheRead: call.cacheRead,
        cacheWrite: call.cacheWrite,
        output: call.output,
      });
    }
  }
  return [...buckets.values()].sort(
    (a, b) =>
      a.at - b.at ||
      a.harness.localeCompare(b.harness) ||
      a.model.localeCompare(b.model),
  );
}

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
codex_lines() { [ ! -d "$1/sessions" ] || find "$1/sessions" -name 'rollout-*.jsonl' ${since} -exec env LC_ALL=C grep -a -H -F -e ${shellQuote('"type":"token_usage_record"')} -e ${shellQuote('"type":"token_count"')} -e ${shellQuote('"type":"turn_context"')} {} + | LC_ALL=C awk ${shellQuote(CODEX_COUNTS)} | LC_ALL=C cut -b 1-${LINE_BYTES}; }
{ ${folders.claude.map((folder) => `claude_lines ${folder};`).join(" ")} } | LC_ALL=C awk ${shellQuote(CLAUDE_CALLS)}
echo ${shellQuote(CODEX_MARK)}
${folders.codex.map((folder) => `codex_lines ${folder}`).join("\n")}
exit 0`,
    ssh,
    signal,
    "reading the transcripts' token counts",
    CALLS_TIMEOUT_MS,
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

/** A response and its repeated counts share a call ID within one rollout. */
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
    const seen = new Set<string>();
    for (const item of parseLines(lines.join("\n"), "codex")) {
      if (item.kind === "model") model = item.model;
      if (item.kind !== "usage" || !item.spent) continue;
      const callModel = item.spent.model ?? item.model ?? model;
      const at = Date.parse(item.time ?? "");
      if (!callModel || !(at > 0)) continue;
      const { id, input, cacheRead, cacheWrite, output } = item.spent;
      if (id !== undefined) {
        if (seen.has(id)) continue;
        seen.add(id);
      }
      calls.push({
        harness: "codex",
        at,
        model: callModel,
        input,
        cacheRead,
        cacheWrite,
        output,
      });
    }
  }
  return calls;
}
