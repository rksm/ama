// Reads an agent's conversation from its transcript, on this machine or over
// SSH: the newest page, older pages, one line in full, and new lines as the
// agent writes them. A subagent's transcript reads the same way, with
// Agent.subagent set. See BRIEF.org, "Agent conversation page". It also reads
// the question that a blocked agent waits on (question.ts), and holds what
// every transcript read shares: the file lookup, the parser of each format,
// and the script runner. The summaries' excerpt (src/ai/transcript.ts) reads
// through them too.
//
// The server calls these functions; the page never names a file.

import { claudeItems } from "./claude.ts";
import { MESSAGE_LINES as CODEX_LINES, codexItems } from "./codex.ts";
import {
  clip,
  type Entry,
  type Item,
  largeItem,
  rewindRanges,
} from "./entries.ts";
import { MESSAGE_LINES as GROK_LINES, grokItems } from "./grok.ts";
import { activeBranch, piItems } from "./pi.ts";
import { type PendingQuestion, pendingQuestion } from "./question.ts";

export interface Page {
  /**
   * Clipped for the page, oldest first. An older page ends with the entries
   * of the line at its `before` again: that line was the newer page's first,
   * which parsed without the line before it.
   */
  entries: Entry[];
  /** Where the next older page ends, or null when this page starts at the conversation's start. */
  before: number | null;
  /** The byte offset after the last complete line: where following starts. */
  end: number;
}

export interface Follower {
  /**
   * Settles when following ends. `fresh` is true when the cursor can never
   * work again, as when the file is gone or the offset does not start a
   * line, so the caller reads a fresh page. Otherwise, such as after stop()
   * or a dropped connection, following can resume from the same cursor.
   */
  ended: Promise<{ reason: string; fresh: boolean }>;
  stop(): void;
}

/**
 * The field of a Herdr agent entry (`agent.list`) that the readers read, and
 * the ID of one of the agent's subagents to read in place of the agent.
 */
export type Agent = { agent_session?: AgentSession | null; subagent?: string };

export type AgentSession = { agent: string; kind: string; value: string };

/** The SSH command prefix for a remote machine, or null for this machine. */
export type Ssh = readonly string[] | null;

/**
 * The items of one parsed line. `previous` is the parsed line before it, the
 * large entry of a line that the reader cut, or undefined.
 */
type Parse = (line: unknown, previous: unknown, after?: number) => Item[];

const PARSERS: Record<string, Parse> = {
  claude: claudeItems,
  codex: codexItems,
  pi: piItems,
  grok: grokItems,
};

const MB = 1_048_576;
/** The first window of a page. Each further window is twice as large. */
const WINDOW_BYTES = MB;
/** A page stops growing once it holds this many entries or read this many bytes. */
const PAGE_ENTRIES = 100;
const PAGE_BYTES = 8 * MB;
/** A longer line leaves the machine cut, and becomes a large item. */
const LINE_BYTES = MB;
// lessismore: a line above 64 MB never loads in full. Revisit when
// transcripts hold such lines; the largest seen so far had 38 MB.
const ENTRY_BYTES = 64 * MB;

type Part = { path: string; start: number; size: number; after?: number };
type Source = {
  parts: Part[];
  base: number;
  size: number;
  parse: Parse;
  format: string;
};

/** Resolve a Codex history chain before reading it. Old files keep all their bytes. */
async function source(
  agent: Agent,
  ssh: Ssh,
  signal?: AbortSignal,
): Promise<Source | null> {
  const file = transcript(agent);
  if (!file) return null;
  const format = agent.agent_session?.agent ?? "";
  const parts: Part[] = [];
  let find = file.find;
  let base = 0;
  let boundary: number | undefined;
  const seen = new Set<string>();
  for (;;) {
    const output = await runScript(
      `${find}\nprintf '%s\\n' "$f" "$base"\nwc -c < "$f"\nhead -c ${LINE_BYTES} "$f" | head -n 1`,
      ssh,
      signal,
    );
    if (output === null) {
      if (parts.length) throw new Error("Codex history base is missing");
      return null;
    }
    const [path = "", baseText = "", sizeText = "", meta = ""] =
      output.split("\n");
    const size = Number(sizeText);
    if (!isOffset(size) || seen.has(path))
      throw new Error("Invalid transcript chain");
    seen.add(path);
    if (boundary !== undefined && boundary > size)
      throw new Error("Codex history boundary is outside its base file");
    base = Number(baseText);
    const part: Part = { path, size, start: 0 };
    parts.unshift(part);
    if (format !== "codex") break;
    let history: { thread_id?: unknown; end_byte_offset?: unknown } | undefined;
    try {
      history = JSON.parse(meta).payload?.history_base;
    } catch {
      throw new Error("Codex rollout header is not complete");
    }
    if (!history) break;
    const id = history.thread_id;
    boundary = history.end_byte_offset as number;
    if (
      typeof id !== "string" ||
      !/^[A-Za-z0-9-]+$/.test(id) ||
      !isOffset(boundary)
    ) {
      throw new Error("Invalid Codex history base");
    }
    part.after = boundary - 1;
    // A base names a file ID, not the newest rollout of that thread.
    find = `${newest([
      `~/.codex/sessions/*/*/*/rollout-*-${shellQuote(id)}.jsonl`,
      `~/.codex/sessions/*/*/*/rollout-*_${shellQuote(id)}.jsonl`,
      `~/.codex/archived_sessions/rollout-*-${shellQuote(id)}.jsonl`,
      `~/.codex/archived_sessions/rollout-*_${shellQuote(id)}.jsonl`,
    ])}\n${agent.subagent ? subagentBase(format) : "base=0"}`;
  }
  let size = 0;
  for (const [i, part] of parts.entries()) {
    part.start = size;
    if (part.after !== undefined) part.after += parts[i - 1]?.start ?? 0;
    size += part.size;
  }
  return { parts, base, size, parse: file.parse, format };
}

/** Shell functions for a byte range of the virtual transcript, without copying its files. */
function sourceScript(source: Source): string {
  return `size=${source.size}
base=${source.base}
part() {
  lo=$((range_start > $2 ? range_start : $2))
  hi=$((range_end < $2 + $3 ? range_end : $2 + $3))
  [ "$hi" -le "$lo" ] || tail -c +$((lo - $2 + 1)) "$1" | head -c $((hi - lo))
}
bytes() {
  range_start=$1
  range_end=$(($1 + $2))
${source.parts.map((p) => `  part ${shellQuote(p.path)} ${p.start} ${p.size}`).join("\n")}
}`;
}

type BranchNode = {
  id: string;
  parent: string | null;
  candidate: boolean;
  significant: boolean;
};

/** A branch can start only at a human Claude prompt, or at a Pi tree line. */
function branchNode(
  format: string,
  line: unknown,
  items: Item[],
): BranchNode | null {
  if (!line || typeof line !== "object") return null;
  const l = line as Record<string, unknown>;
  if (
    format === "pi" &&
    typeof l.id === "string" &&
    (typeof l.parentId === "string" || l.parentId === null)
  ) {
    return { id: l.id, parent: l.parentId, candidate: true, significant: true };
  }
  if (
    format !== "claude" ||
    l.isSidechain ||
    typeof l.uuid !== "string" ||
    (typeof l.parentUuid !== "string" && l.parentUuid !== null)
  )
    return null;
  const prompt = items.some((i) => i.kind === "prompt" && !i.queued);
  return {
    id: l.uuid,
    parent: l.parentUuid,
    candidate: l.type === "user" && prompt && !l.logicalParentUuid,
    // Notifications and hook attachments may share a parent. They do not
    // advance the conversation against which a human prompt is compared.
    significant:
      items.some((i) =>
        ["prompt", "reply", "call", "result", "thinking"].includes(i.kind),
      ) ||
      l.subtype === "local_command" ||
      l.subtype === "compact_boundary" ||
      l.isCompactSummary === true,
  };
}

/** Find the conversation line before a read window, skipping bookkeeping. */
async function previousBranch(
  file: Source,
  before: number,
  ssh: Ssh,
  signal?: AbortSignal,
): Promise<{ node: BranchNode; at: number } | undefined> {
  let end = before;
  let length = WINDOW_BYTES;
  while (end > file.base) {
    const start = Math.max(file.base, end - length);
    const text = await runScript(
      `${sourceScript(file)}\nbytes ${start} ${end - start} | LC_ALL=C grep -a -b '' | LC_ALL=C cut -b 1-${LINE_BYTES + 32}`,
      ssh,
      signal,
    );
    const rows = (text ?? "").trimEnd().split("\n");
    for (const row of rows.toReversed()) {
      const colon = row.indexOf(":");
      const at = start + Number(row.slice(0, colon));
      const parsed = parseLine(
        file.parse,
        at,
        row.slice(colon + 1),
        0,
        undefined,
      );
      const node = branchNode(file.format, parsed.line, parsed.entries);
      if (node?.significant) return { node, at };
    }
    if (start === file.base) break;
    // Include a line cut by the window in the next, larger read.
    length *= 2;
    end = before;
  }
  return undefined;
}

/** Stateful only within a batch; parents outside it are looked up on the agent's machine. */
async function branchReader(
  file: Source,
  from: number,
  ssh: Ssh,
  signal?: AbortSignal,
) {
  const branching = file.format === "claude" || file.format === "pi";
  let previous = branching
    ? await previousBranch(file, from, ssh, signal)
    : undefined;
  const offsets = new Map<string, number>();
  if (previous) offsets.set(previous.node.id, previous.at);
  let previousLine: unknown;
  return async (at: number, text: string, bytes: number) => {
    const parsed = parseLine(file.parse, at, text, bytes, previousLine);
    previousLine = parsed.line;
    const node = branchNode(file.format, parsed.line, parsed.entries);
    let after = file.parts.find((part) => part.start === at)?.after;
    if (node) {
      if (node.candidate && previous && node.parent !== previous.node.id) {
        let parent =
          node.parent === null ? file.base - 1 : offsets.get(node.parent);
        if (
          parent === undefined &&
          node.parent &&
          /^[A-Za-z0-9_-]+$/.test(node.parent)
        ) {
          const field = file.format === "claude" ? "uuid" : "id";
          const pattern = `"${field}"[[:space:]]*:[[:space:]]*"${node.parent}"`;
          const found = await runScript(
            `${sourceScript(file)}\nbytes 0 ${at} | LC_ALL=C grep -a -b -E ${shellQuote(pattern)} | LC_ALL=C cut -b 1-${LINE_BYTES + 32}`,
            ssh,
            signal,
          );
          for (const row of (found ?? "").split("\n")) {
            const colon = row.indexOf(":");
            try {
              // A tool's input can contain a field with the same name.
              const line = JSON.parse(row.slice(colon + 1));
              if (line[field] === node.parent) {
                parent = Number(row.slice(0, colon));
                break;
              }
            } catch {
              /* A cut or malformed line is not a parent. */
            }
          }
        }
        if (parent !== undefined && parent < previous.at) after = parent;
      }
      offsets.set(node.id, at);
      if (node.significant) previous = { node, at };
    }
    if (after === undefined) return parsed;
    const items: Item[] =
      file.format === "codex"
        ? [
            { kind: "rewind", after, time: parsed.items[0]?.time ?? null },
            ...parsed.items,
          ]
        : file.parse(parsed.line, undefined, after);
    return {
      line: parsed.line,
      items,
      entries: items
        .filter((i) => i.kind !== "usage")
        .map((item, n) => ({ ...item, at, n })),
    };
  };
}
/** The newest entries, or null when the agent has no transcript that the dashboard reads. */
export function newestPage(
  agent: Agent,
  ssh: Ssh,
  signal?: AbortSignal,
): Promise<Page | null> {
  return readPage(agent, ssh, null, signal);
}

/**
 * The page of entries that ends before byte `before`, or null without a
 * transcript. `before` must be a line start, as an earlier page gave out;
 * any other offset gets null too.
 */
export async function olderPage(
  agent: Agent,
  ssh: Ssh,
  before: number,
  signal?: AbortSignal,
): Promise<Page | null> {
  if (!isOffset(before)) return null;
  return readPage(agent, ssh, before, signal);
}

/**
 * Reads windows of the transcript back from `before`, or from the file's
 * end, until the page is full. One script per window prints
 * its size, the window's start, whether the window ends at a line start, and
 * $base, then prints each line of the window with its byte offset in the
 * window. `cut` keeps a line of an image from crossing the network in full.
 */
async function readPage(
  agent: Agent,
  ssh: Ssh,
  before: number | null,
  signal?: AbortSignal,
): Promise<Page | null> {
  const file = await source(agent, ssh, signal);
  if (!file) return null;
  let entries: Entry[] = [];
  let end = before; // where the next window ends; null for the file's end
  let pageEnd: number | null = null;
  let length = WINDOW_BYTES;
  let read = 0;
  /** The newer window's first line, which parsed without the line before it. */
  let first: { at: number; text: string; bytes: number } | undefined;
  // An older page starts the window before the newer page's first line. A
  // line above LINE_BYTES parses the same either way, so it stays out.
  if (before !== null && isOffset(before)) {
    const line = await runScript(
      `${sourceScript(file)}
${startsLine(before)} || exit 1
bytes ${before} ${LINE_BYTES + 1} | head -n 1`,
      ssh,
      signal,
    );
    if (line?.endsWith("\n")) {
      const text = line.slice(0, -1);
      first = { at: before, text, bytes: Buffer.byteLength(text) };
    }
  }
  for (;;) {
    // grep needs -a, or a file with a NUL byte, as a crash can leave, counts
    // as binary. The cut leaves room for grep's offset in front of the line.
    // An offset below $base gives no lines: such a `before` is not complete.
    const output = await runScript(
      `${sourceScript(file)}
end=${end ?? "$size"}
start=$((end - ${length} > base ? end - ${length} : base))
${startsLine("$end")} && complete=1 || complete=0
echo "$size $start $complete $base"
[ $start -gt $end ] || bytes "$start" "$((end - start))" | LC_ALL=C grep -a -b '' | LC_ALL=C cut -b 1-${LINE_BYTES + 32}`,
      ssh,
      signal,
    );
    if (output === null) return null;
    const [head = "", ...rows] = output.split("\n");
    rows.pop(); // the empty rest after the last newline
    const [size = 0, start = 0, complete = 0, base = 0] = head
      .trim()
      .split(/\s+/)
      .map(Number);
    // An older page ends at a line start.
    if (before !== null && !complete) return null;
    end ??= size;
    read += end - start;
    const lines = rows.map((row) => {
      const colon = row.indexOf(":");
      const at = start + Number(row.slice(0, colon));
      return { at, text: row.slice(colon + 1) };
    });
    // The window cuts its first line, unless it starts at the conversation's start.
    if (start > base) lines.shift();
    // The window lies inside one long line. A larger one finds its start.
    if (start > base && lines.length === 0) {
      length *= 2;
      continue;
    }
    // A last line without its newline is still being written. The page ends
    // before it, so following starts with it.
    const linesEnd = complete ? end : (lines.pop()?.at ?? end);
    pageEnd ??= linesEnd;

    const sized = lines.map((line, i) => ({
      ...line,
      bytes: (lines[i + 1]?.at ?? linesEnd) - line.at - 1,
    }));
    const windowEntries: Entry[] = [];
    const reader = await branchReader(file, lines[0]?.at ?? linesEnd, ssh, signal);
    for (const { at, text, bytes } of sized) {
      const parsed = await reader(at, text, bytes);
      windowEntries.push(...parsed.entries.map(clip));
    }
    // This window ends with the line before the newer window's first line,
    // so that line parses again with it: a Codex prompt takes its images
    // from the line before it, and a Pi line its branch change.
    if (first) {
      const { at, text, bytes } = first;
      const again = await reader(at, text, bytes);
      entries = [
        ...again.entries.map(clip),
        ...entries.filter((e) => e.at !== at),
      ];
    }
    entries = [...windowEntries, ...entries];
    first = sized[0];

    if (start === base) return { entries, before: null, end: pageEnd };
    end = lines[0]?.at ?? linesEnd;
    if (entries.length >= PAGE_ENTRIES || read >= PAGE_BYTES) {
      return { entries, before: end, end: pageEnd };
    }
    length = Math.min(length * 2, PAGE_BYTES - read);
  }
}

/**
 * The entries of the line at byte `at`, unclipped. With `previous`, the
 * offset of the line right before it, the line parses with that one, as in
 * a page: a Codex prompt takes its images from it (see ImageLine). Empty
 * for a line that holds no conversation, or that does not parse. Null
 * without a transcript, when an offset does not start a line, when
 * `previous` is not the line right before, or when a line is not complete
 * or above ENTRY_BYTES.
 */
export async function lineEntries(
  agent: Agent,
  ssh: Ssh,
  at: number,
  signal?: AbortSignal,
  previous?: number,
): Promise<Entry[] | null> {
  const file = await source(agent, ssh, signal);
  const offsets = previous === undefined ? [at] : [previous, at];
  if (!file || !offsets.every(isOffset)) return null;
  const text = await runScript(
    `${sourceScript(file)}
${offsets
  .map(
    (offset) => `${startsLine(offset)} || exit 1
bytes ${offset} ${ENTRY_BYTES} | head -n 1`,
  )
  .join("\n")}`,
    ssh,
    signal,
  );
  // Without its newline, a line is still being written, or it is larger
  // than ENTRY_BYTES. Then it runs into the next one, and the count is off.
  if (text === null || !text.endsWith("\n")) return null;
  const lines = text.slice(0, -1).split("\n");
  if (lines.length !== offsets.length) return null;
  const reader = await branchReader(file, previous ?? at, ssh, signal);
  if (previous !== undefined) {
    const before = lines[0] ?? "";
    if (previous + Buffer.byteLength(before) + 1 !== at) return null;
    await reader(previous, before, 0);
  }
  return (await reader(at, lines.at(-1) ?? "", 0)).entries;
}

/**
 * The choice question that the agent waits on, from the end of its
 * transcript, or null. While the agent waits, only bookkeeping lines follow
 * the question's call, so the last LINE_BYTES hold it.
 */
export async function readQuestion(
  agent: Agent,
  ssh: Ssh,
  signal?: AbortSignal,
): Promise<PendingQuestion | null> {
  const file = transcript(agent);
  const format = agent.agent_session?.agent;
  if (!file || !format) return null;
  const text = await runScript(
    `${file.find}\ntail -c ${LINE_BYTES} "$f"`,
    ssh,
    signal,
  );
  return text === null
    ? null
    : pendingQuestion(format, parseLines(text, format));
}

/**
 * The items of the lines in `text`, a part of a transcript in `format`, each
 * parsed without the line before it. A line that does not parse, such as a
 * cut one, gives none. Pi's lines follow the active branch, and so give no
 * branch dividers.
 */
export function parseLines(text: string, format: string): Item[] {
  const parse = PARSERS[format];
  if (!parse) return [];
  let lines: unknown[] = text.split("\n").flatMap((line) => {
    try {
      return [JSON.parse(line)];
    } catch {
      return []; // such as a cut line, or one the agent is still writing
    }
  });
  if (format === "pi") lines = activeBranch(lines);
  return lines.flatMap((line) => {
    try {
      return parse(line, undefined);
    } catch {
      return []; // the parsers trust the field types, and this one was wrong
    }
  });
}

/** The first prompt and recent items still in context, for summaries. */
export async function summaryItems(
  agent: Agent,
  ssh: Ssh,
  signal?: AbortSignal,
): Promise<{ first: Item | undefined; recent: Item[] } | null> {
  const file = await source(agent, ssh, signal);
  if (!file) return null;
  const patterns =
    file.format === "codex"
      ? [...CODEX_LINES, '"type":"session_meta"']
      : file.format === "grok"
        ? GROK_LINES
        : null;
  const filter = patterns
    ? ` | LC_ALL=C grep -a -F ${patterns.map((p) => `-e ${shellQuote(p)}`).join(" ")}`
    : "";
  // Keep offsets before filtering. They also name the rewind ranges.
  // lessismore: Claude and Pi reads scan all lines to find dropped branches.
  // Revisit when the size of their transcripts makes summary reads slow.
  const text = await runScript(
    `${sourceScript(file)}\nbytes 0 ${file.size} | LC_ALL=C grep -a -b ''${filter} | LC_ALL=C cut -b 1-${LINE_BYTES + 32}`,
    ssh,
    signal,
  );
  if (text === null) return null;
  const reader = await branchReader(file, 0, ssh, signal);
  const items: (Item & { at: number; position: number })[] = [];
  let position = 0;
  for (const row of text.split("\n")) {
    const colon = row.indexOf(":");
    if (colon < 0) continue;
    const at = Number(row.slice(0, colon));
    const parsed = await reader(at, row.slice(colon + 1), 0);
    position += Buffer.byteLength(row) + 1;
    items.push(
      ...parsed.items
        .filter((i) => ["prompt", "reply", "usage", "rewind"].includes(i.kind))
        .map((i) => ({ ...i, at, position })),
    );
  }
  const ranges = rewindRanges(items);
  const active = items.filter(
    (i) => !ranges.some((r) => r.after < i.at && i.at < r.at),
  );
  return {
    first: active.find((i) => i.kind === "prompt"),
    recent: active.filter((i) =>
      patterns
        ? i.position > position - 8_000_000
        : i.at >= file.size - 8_000_000,
    ),
  };
}

/**
 * Follows the transcript from byte `from`, a line start. Calls `onEntries`
 * with the clipped entries of each batch of new complete lines and the byte
 * offset after them.
 */
export function follow(
  agent: Agent,
  ssh: Ssh,
  from: number,
  onEntries: (entries: Entry[], end: number) => void,
): Follower {
  if (agent.agent_session?.agent === "codex")
    return followChain(agent, ssh, from, onEntries);
  const file = transcript(agent);
  if (!file) {
    const ended = Promise.resolve({ reason: "no transcript", fresh: true });
    return { ended, stop() {} };
  }
  if (!isOffset(from)) throw new Error(`not a byte offset: ${from}`);
  // GNU tail notices a reader that went away only on a pipe, and Bun gives
  // its children a socket. So --pid ends tail here when the server dies
  // without calling stop(). On agent-1, closing the SSH channel ends it.
  // lessismore: tail sends every byte of a long line, such as a 38 MB
  // screenshot, though the server keeps only its first LINE_BYTES. Revisit
  // when an open page slows a remote machine's connection.
  const script = `${file.find}
size=$(wc -c < "$f")
bytes() { tail -c +$(($1 + 1)) "$f" | head -c "$2"; }
${startsLine(from)} || exit 2
exec tail -c +${from + 1} -F --pid=$PPID "$f"`;
  const proc = Bun.spawn([...(ssh ?? []), "sh", "-s"], {
    stdin: new Blob([script]),
    stdout: "pipe",
    stderr: "pipe",
  });
  let stopped = false;
  let failure: string | null = null;
  const metadata = new AbortController();

  // Splits the output into lines. A line can arrive in several chunks, and
  // offsets count bytes, so the split works on bytes. It keeps at most the
  // first LINE_BYTES of a line, all that a large item needs, and only counts
  // the rest.
  const read = async () => {
    let offset = from;
    const resolved = await source(agent, ssh, metadata.signal);
    if (!resolved) return;
    const reader = await branchReader(resolved, from, ssh, metadata.signal);
    let kept: Uint8Array[] = [];
    let bytes = 0; // of the current line so far
    for await (const chunk of proc.stdout) {
      const entries: Entry[] = [];
      let start = 0;
      for (;;) {
        const newline = chunk.indexOf(10, start);
        const part = chunk.subarray(
          start,
          newline === -1 ? undefined : newline,
        );
        if (bytes < LINE_BYTES) kept.push(part.subarray(0, LINE_BYTES - bytes));
        bytes += part.length;
        if (newline === -1) break;
        const text = Buffer.concat(kept).toString();
        const parsed = await reader(offset, text, bytes);
        entries.push(...parsed.entries.map(clip));
        offset += bytes + 1;
        kept = [];
        bytes = 0;
        start = newline + 1;
      }
      if (entries.length > 0 && !stopped) onEntries(entries, offset);
    }
  };
  const reading = read().catch((err) => {
    failure = `following the transcript failed: ${err instanceof Error ? err.message : String(err)}`;
    proc.kill();
  });

  const ended = (async () => {
    const code = await proc.exited;
    if (stopped) return { reason: "stopped", fresh: false };
    // Lines the process wrote before it ended still come before the end.
    await reading;
    if (failure) return { reason: failure, fresh: false };
    if (code === 1) return { reason: "no transcript", fresh: true };
    if (code === 2) {
      return { reason: `byte ${from} does not start a line`, fresh: true };
    }
    const stderr = await new Response(proc.stderr).text();
    const reason = `following the transcript ended (${code}): ${stderr.trim()}`;
    return { reason, fresh: false };
  })();
  return {
    ended,
    stop() {
      stopped = true;
      metadata.abort();
      proc.kill();
    },
  };
}

/** Codex rotates files on rewind. Poll the chain as well as its newest bytes. */
function followChain(
  agent: Agent,
  ssh: Ssh,
  from: number,
  onEntries: (entries: Entry[], end: number) => void,
): Follower {
  if (!isOffset(from)) throw new Error(`not a byte offset: ${from}`);
  const controller = new AbortController();
  const ended = (async () => {
    let offset = from;
    try {
      while (!controller.signal.aborted) {
        const file = await source(agent, ssh, controller.signal);
        if (!file) return { reason: "no transcript", fresh: true };
        let length = WINDOW_BYTES;
        while (offset <= file.size && !controller.signal.aborted) {
          const end = Math.min(file.size, offset + length);
          const output = await runScript(
            `${sourceScript(file)}
${startsLine(offset)} || exit 1
${startsLine(end)} && complete=1 || complete=0
echo "$complete"
bytes ${offset} ${end - offset} | LC_ALL=C grep -a -b '' | LC_ALL=C cut -b 1-${LINE_BYTES + 32}`,
            ssh,
            controller.signal,
          );
          if (output === null)
            return {
              reason: `byte ${offset} does not start a line`,
              fresh: true,
            };
          const [complete, ...rows] = output.split("\n");
          rows.pop();
          const lines = rows.map((row) => {
            const colon = row.indexOf(":");
            return {
              at: offset + Number(row.slice(0, colon)),
              text: row.slice(colon + 1),
            };
          });
          const through = complete === "1" ? end : (lines.pop()?.at ?? offset);
          if (through === offset && end < file.size) {
            length *= 2;
            continue;
          }
          const reader = await branchReader(
            file,
            offset,
            ssh,
            controller.signal,
          );
          const entries: Entry[] = [];
          for (const [i, line] of lines.entries()) {
            entries.push(
              ...(
                await reader(
                  line.at,
                  line.text,
                  (lines[i + 1]?.at ?? through) - line.at - 1,
                )
              ).entries.map(clip),
            );
          }
          offset = through;
          if (entries.length && !controller.signal.aborted)
            onEntries(entries, offset);
          if (end === file.size) break;
          length = WINDOW_BYTES;
        }
        if (offset > file.size)
          return { reason: "transcript shrank", fresh: true };
        await Bun.sleep(1000);
      }
    } catch (error) {
      if (!controller.signal.aborted)
        return { reason: String(error), fresh: false };
    }
    return { reason: "stopped", fresh: false };
  })();
  return { ended, stop: () => controller.abort() };
}

/**
 * The entries of the line at byte `at` of `bytes` bytes, and the parsed line,
 * which the next line's parse gets as `previous`. A line above LINE_BYTES
 * arrives cut, so it becomes a large item, and the next line gets that.
 */
function parseLine(
  parse: Parse,
  at: number,
  text: string,
  bytes: number,
  previous: unknown,
): { entries: Entry[]; items: Item[]; line: unknown } {
  if (bytes > LINE_BYTES) {
    const large = { ...largeItem(text, bytes), at, n: 0 };
    return { entries: [large], items: [], line: large };
  }
  let line: unknown;
  let items: Item[];
  try {
    line = JSON.parse(text);
    // The parsers trust the field types that the agents write. A line with
    // a wrong type counts as a line that does not parse.
    items = parse(line, previous);
  } catch {
    return { entries: [], items: [], line: undefined }; // such as a line a crash left
  }
  const shown = items.filter((item) => item.kind !== "usage");
  return { entries: shown.map((item, n) => ({ ...item, at, n })), items, line };
}

/**
 * Whether the dashboard reads the agent's transcript: it knows the format,
 * and the session reference passes the check. The file may not exist yet,
 * as Claude writes it only at the first prompt.
 */
export function readsTranscript(agent: Agent): boolean {
  return transcript(agent) !== null;
}

/**
 * The agent's transcript, or with `subagent` set, that subagent's: the
 * script lines that set $f to its newest file and $base to the byte offset
 * where its conversation starts, or exit with 1 without one and 3 when it
 * cannot be read, and the parser of its lines. Null for an agent whose
 * transcript the dashboard does not read, and for a subagent ID that fails
 * SUBAGENT_ID.
 */
export function transcript(
  agent: Agent,
): { find: string; parse: Parse } | null {
  const session = agent.agent_session;
  const parse = session && PARSERS[session.agent];
  const find = session && findTranscript(session);
  if (!session || !parse || !find) return null;
  const { subagent } = agent;
  if (subagent === undefined) return { find: `${find}\nbase=0`, parse };
  const findChild = findSubagent(session);
  if (!SUBAGENT_ID.test(subagent) || !findChild) return null;
  return {
    find: `${find}\nid=${shellQuote(subagent)}\n${findChild}\n${subagentBase(session.agent)}`,
    parse,
  };
}

/** A subagent ID: no "/" and no ".", so it cannot leave the folder a script puts it in. */
export const SUBAGENT_ID = /^[A-Za-z0-9_-]{1,128}$/;

/**
 * The script lines that set $f to the newest transcript file of `session`,
 * or exit with 1, or with 3 when the user cannot read it. Null when the
 * session reference fails the check, or when an ID names no place the
 * dashboard knows. A Grok session is a folder of files: the readers read
 * its updates.jsonl.
 */
export function findTranscript(session: AgentSession): string | null {
  // Agents report their own session reference to Herdr, so check it: a path
  // must be an absolute transcript path, and an ID must not leave its folder.
  const { agent, kind, value } = session;
  let paths: string[] = [];
  if (kind === "path") {
    if (value.startsWith("/") && value.endsWith(".jsonl")) {
      paths = [shellQuote(value)];
    }
  } else if (!value.includes("/")) {
    // Pi reports a path instead of an ID.
    paths = idPaths(agent, shellQuote(value));
  }
  return paths.length ? newest(paths, agent === "codex") : null;
}

/**
 * The script lines that set $f to the transcript of the agent's subagent
 * whose ID is in $id, or exit with 1 when the agent has no such subagent,
 * and with 3 when the user cannot read it. They run after the agent's own
 * find lines, which set $f to the agent's transcript. Each format checks
 * that the file belongs to the agent: Claude and Grok by its place, Codex
 * and Pi by the parent that the file's first line names. Null for a format
 * without subagents. See BRIEF.org, "Agent conversation page", Subagents.
 */
export function findSubagent(session: AgentSession): string | null {
  // The JSON of a field in the child's first line that names the parent.
  const names = (key: string) =>
    shellQuote(`"${key}":${JSON.stringify(session.value)}`);
  switch (session.agent) {
    case "claude":
      return newest([`"\${f%.jsonl}/subagents/agent-$id.jsonl"`]);
    case "codex":
      // lessismore: Codex reports a thread ID. With a path, no child passes
      // the check. Revisit when Codex reports a path.
      return `${newest(idPaths("codex", '"$id"'), true)}
head -c 2048 "$f" | grep -q -F ${names("parent_thread_id")} || exit 1`;
    case "pi":
      // A child's file name ends in its ID.
      return `${newest([`${shellQuote(piSessionsRoot(session.value))}/*/*_"$id".jsonl`])}
head -n 1 "$f" | grep -q -F ${names("parentSession")} || exit 1`;
    case "grok":
      return `[ -f "\${f%/*}/subagents/$id/meta.json" ] || exit 1
${newest(idPaths("grok", '"$id"'))}`;
    default:
      return null;
  }
}

/**
 * The folder of all Pi session folders, from the path of one session. Pi
 * keeps each session in the folder of its cwd, one level below this one,
 * so a child sits under the same root as its parent, though maybe in
 * another cwd's folder.
 */
export function piSessionsRoot(path: string): string {
  return path.split("/").slice(0, -2).join("/");
}

/**
 * The context window of a Pi model, `<provider>/<id>`, from Pi's model
 * catalog on the agent's machine, or null when the catalog does not list
 * it. The catalog sits in Pi's agent folder, above its sessions folder.
 */
export async function piContextWindow(
  sessionPath: string,
  model: string,
  ssh: Ssh,
  signal?: AbortSignal,
): Promise<number | null> {
  const folder = piSessionsRoot(sessionPath).split("/").slice(0, -1).join("/");
  const file = shellQuote(`${folder}/models-store.json`);
  // lessismore: reads the whole catalog, 600 kB, at each read. Revisit when
  // reads of Pi agents on remote machines get slow.
  const text = await runScript(
    `cat ${file} 2>/dev/null || exit 1`,
    ssh,
    signal,
  );
  if (text === null) return null;
  type Catalog = Record<
    string,
    { models?: { id?: unknown; contextWindow?: unknown }[] }
  >;
  try {
    for (const [provider, { models }] of Object.entries(
      JSON.parse(text) as Catalog,
    )) {
      const found = models?.find((m) => `${provider}/${m.id}` === model);
      const window = found?.contextWindow;
      if (found)
        return typeof window === "number" && window > 0 ? window : null;
    }
  } catch {
    // A catalog that does not fit this shape gives no window.
  }
  return null;
}

/**
 * The script lines that set $base to the byte offset where the subagent's
 * own conversation starts in $f. Some subagents start with a copy of
 * another agent's history:
 *
 * - A Codex child, with its parent's. Its own part starts at its first
 *   inter_agent_communication_metadata line.
 * - A Claude fork of a subagent, with that subagent's history. Every fork
 *   starts with its parent's Agent call. A fork's own part starts at its
 *   first prompt, which opens with the fork boilerplate. Its meta file
 *   marks it as a fork, so other subagents' files are not searched.
 *
 * The lines sat at most 3.9 MB in, so each search stops at 16 MB.
 */
export function subagentBase(agent: string): string {
  const firstLine = (text: string) =>
    `base=$(head -c ${16 * MB} "$f" | LC_ALL=C grep -a -b -m 1 -F ${shellQuote(text)} | cut -d : -f 1)`;
  switch (agent) {
    case "codex":
      return `${firstLine('"type":"inter_agent_communication_metadata"')}
base=\${base:-0}`;
    case "claude":
      return `if grep -q -E '"isFork": *true' "\${f%.jsonl}.meta.json" 2>/dev/null; then
${firstLine('"text":"<fork-boilerplate>')}
fi
base=\${base:-0}`;
    default:
      return "base=0";
  }
}

/**
 * The globs of the transcript of the session whose ID is the shell word
 * `id`, from the home folder. None for a format without IDs.
 */
function idPaths(agent: string, id: string): string[] {
  switch (agent) {
    case "claude":
      return [`~/.claude/projects/*/${id}.jsonl`];
    case "codex":
      return [
        `~/.codex/sessions/*/*/*/rollout-*-${id}.jsonl`,
        `~/.codex/sessions/*/*/*/rollout-*-${id}_*.jsonl`,
        `~/.codex/archived_sessions/rollout-*-${id}.jsonl`,
        `~/.codex/archived_sessions/rollout-*-${id}_*.jsonl`,
      ];
    case "grok":
      return [`~/.grok/sessions/*/${id}/updates.jsonl`];
    default:
      return [];
  }
}

/** The script lines that set $f to the newest file of `paths`, or exit with 1 without one and 3 when it cannot be read. */
function newest(paths: string[], rollout = false): string {
  // Rollout names carry their creation time. A copy or equal mtimes must
  // not make the reader switch back to an older file of the thread.
  const list = rollout
    ? `for candidate in ${paths.join(" ")}; do [ ! -f "$candidate" ] || printf '%s\\t%s\\n' "\${candidate##*/}" "$candidate"; done | sort -r | cut -f 2-`
    : `ls -t ${paths.join(" ")} 2>/dev/null`;
  return `f=$(${list} | head -n 1)
[ -n "$f" ] || exit 1
[ -r "$f" ] || { echo "cannot read $f" >&2; exit 3; }`;
}

/**
 * Runs a transcript script here, or on a remote machine through `ssh`, and
 * returns its output. The script exits with 1 when it finds no transcript:
 * then the answer is null. The server's check of a new workspace's folder,
 * and its save of a prompt's images, run their scripts here too, and name
 * them in `what` for the errors.
 */
export async function runScript(
  script: string,
  ssh: Ssh,
  signal?: AbortSignal,
  what = "reading the transcript",
): Promise<string | null> {
  // A stuck command would otherwise hold a refresh slot or a request for
  // good. Every wait races this deadline: after a kill, a child of `sh`, or
  // the shared SSH master of a remote machine, can keep the pipes open.
  const deadline = AbortSignal.any([
    AbortSignal.timeout(READ_TIMEOUT_MS),
    ...(signal ? [signal] : []),
  ]);
  const proc = Bun.spawn([...(ssh ?? []), "sh", "-s"], {
    stdin: new Blob([script]),
    stdout: "pipe",
    stderr: "pipe",
    signal: deadline,
  });
  // Made after the spawn: a spawn that throws must not leave it unhandled.
  const late = new Promise<never>((_, reject) =>
    deadline.addEventListener("abort", () =>
      reject(
        new Error(
          `${what} took more than ${READ_TIMEOUT_MS / 1000} s, or the server stopped`,
        ),
      ),
    ),
  );
  const output = Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  const [text, stderr] = await Promise.race([output, late]);
  const code = await Promise.race([proc.exited, late]);
  if (code === 1) return null;
  if (code !== 0) {
    throw new Error(`${what} failed (${code}): ${stderr.trim()}`);
  }
  return text;
}

const READ_TIMEOUT_MS = 30_000;

export function shellQuote(s: string): string {
  return `'${s.replaceAll("'", `'\\''`)}'`;
}

/**
 * A shell test that byte `offset` starts a line of the virtual transcript:
 * it lies between $base and $size, and it is $base or follows a
 * newline. `$(…)` drops a trailing newline, so it is empty when the byte
 * before is one.
 */
function startsLine(offset: number | string): string {
  return `{ [ ${offset} -ge "$base" ] && [ ${offset} -le "$size" ] && { [ ${offset} -eq "$base" ] || [ -z "$(bytes $((${offset} - 1)) 1)" ]; }; }`;
}

/** Offsets go into shell scripts, so they must be whole numbers. */
function isOffset(n: number): boolean {
  return Number.isSafeInteger(n) && n >= 0;
}
