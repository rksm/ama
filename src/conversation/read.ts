// Reads an agent's conversation from its transcript, on this machine or over
// SSH: the newest page, older pages, one line in full, and new lines as the
// agent writes them. See BRIEF.org, "Agent conversation page".
//
// The server calls these functions; the page never names a file.

import {
  type Agent,
  runScript,
  type Ssh,
  shellQuote,
} from "../ai/transcript.ts";
import { claudeItems } from "./claude.ts";
import { codexItems } from "./codex.ts";
import { clip, type Entry, type Item, largeItem } from "./entries.ts";
import { grokItems } from "./grok.ts";
import { piItems } from "./pi.ts";

export interface Page {
  /** Clipped for the page, oldest first. */
  entries: Entry[];
  /** Where the next older page ends, or null when this page starts at the file's start. */
  before: number | null;
  /** The byte offset after the last complete line: where following starts. */
  end: number;
}

export interface Follower {
  /** Settles when following ends, with the reason. */
  ended: Promise<string>;
  stop(): void;
}

interface Format {
  /** Shell globs, from the home folder, for a session ID that is already shell-quoted. Pi reports a path instead. */
  paths?: (id: string) => string[];
  /** The items of one parsed line. `previous` is the parsed line before it, or undefined. */
  parse: (line: unknown, previous: unknown) => Item[];
}

const FORMATS: Record<string, Format> = {
  claude: {
    paths: (id) => [`~/.claude/projects/*/${id}.jsonl`],
    parse: claudeItems,
  },
  codex: {
    paths: (id) => [
      `~/.codex/sessions/*/*/*/rollout-*-${id}.jsonl`,
      `~/.codex/archived_sessions/rollout-*-${id}.jsonl`,
    ],
    parse: codexItems,
  },
  pi: { parse: piItems },
  grok: {
    paths: (id) => [`~/.grok/sessions/*/${id}/updates.jsonl`],
    parse: grokItems,
  },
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
 * end, until the page is full. One script per window finds the file, prints
 * its size and whether the window ends at a line start, then prints each
 * line of the window with its byte offset in the window. `cut` keeps a line
 * of an image from crossing the network in full.
 */
async function readPage(
  agent: Agent,
  ssh: Ssh,
  before: number | null,
  signal?: AbortSignal,
): Promise<Page | null> {
  const file = transcript(agent);
  if (!file) return null;
  let entries: Entry[] = [];
  let end = before; // where the next window ends; null for the file's end
  let pageEnd: number | null = null;
  let length = WINDOW_BYTES;
  let read = 0;
  for (;;) {
    // grep needs -a, or a file with a NUL byte, as a crash can leave, counts
    // as binary. The cut leaves room for grep's offset in front of the line.
    const output = await runScript(
      `${file.find}
size=$(wc -c < "$f")
end=${end ?? "$size"}
start=$((end > ${length} ? end - ${length} : 0))
${startsLine("$end")} && complete=1 || complete=0
echo "$size $start $complete"
tail -c +$((start + 1)) "$f" | head -c $((end - start)) | LC_ALL=C grep -a -b '' | LC_ALL=C cut -b 1-${LINE_BYTES + 32}`,
      ssh,
      signal,
    );
    if (output === null) return null;
    const [head = "", ...rows] = output.split("\n");
    rows.pop(); // the empty rest after the last newline
    const [size = 0, start = 0, complete = 0] = head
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
    // The window cuts its first line, unless it starts at the file's start.
    if (start > 0) lines.shift();
    // The window lies inside one long line. A larger one finds its start.
    if (start > 0 && lines.length === 0) {
      length *= 2;
      continue;
    }
    // A last line without its newline is still being written. The page ends
    // before it, so following starts with it.
    const linesEnd = complete ? end : (lines.pop()?.at ?? end);
    pageEnd ??= linesEnd;

    const windowEntries: Entry[] = [];
    let previous: unknown;
    lines.forEach((line, i) => {
      const bytes = (lines[i + 1]?.at ?? linesEnd) - line.at - 1;
      const parsed = parseLine(file.parse, line.at, line.text, bytes, previous);
      windowEntries.push(...parsed.entries.map(clip));
      previous = parsed.line;
    });
    entries = [...windowEntries, ...entries];

    if (start === 0) return { entries, before: null, end: pageEnd };
    end = lines[0]?.at ?? linesEnd;
    if (entries.length >= PAGE_ENTRIES || read >= PAGE_BYTES) {
      return { entries, before: end, end: pageEnd };
    }
    length = Math.min(length * 2, PAGE_BYTES - read);
  }
}

/** The entries of the line at byte `at`, unclipped, or null without a transcript or such a line. */
export async function lineEntries(
  agent: Agent,
  ssh: Ssh,
  at: number,
  signal?: AbortSignal,
): Promise<Entry[] | null> {
  const file = transcript(agent);
  if (!file || !isOffset(at)) return null;
  const text = await runScript(
    `${file.find}
${startsLine(at)} || exit 1
tail -c +${at + 1} "$f" | head -c ${ENTRY_BYTES} | head -n 1`,
    ssh,
    signal,
  );
  // Without its newline, the line is still being written, or it is larger
  // than ENTRY_BYTES.
  if (text === null || !text.endsWith("\n")) return null;
  const { entries } = parseLine(
    file.parse,
    at,
    text.slice(0, -1),
    0,
    undefined,
  );
  return entries.length ? entries : null;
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
  const file = transcript(agent);
  if (!file) return { ended: Promise.resolve("no transcript"), stop() {} };
  if (!isOffset(from)) throw new Error(`not a byte offset: ${from}`);
  // tail waits for the file to grow, so it notices a closed pipe only when
  // it writes. On another machine, sshd ends it once its SSH channel closes,
  // as stop() does. Here, --pid ends it when the server goes away without
  // stopping it.
  const script = `${file.find}
${startsLine(from)} || exit 2
exec tail -c +${from + 1} -F --pid=$PPID "$f"`;
  const proc = Bun.spawn([...(ssh ?? []), "sh", "-s"], {
    stdin: new Blob([script]),
    stdout: "pipe",
    stderr: "pipe",
  });
  let stopped = false;
  let failure: string | null = null;

  // Splits the output into lines. A line can arrive in several chunks, and
  // offsets count bytes, so the split works on bytes.
  const read = async () => {
    let offset = from;
    let previous: unknown;
    let pending: Uint8Array[] = [];
    for await (const chunk of proc.stdout) {
      const entries: Entry[] = [];
      let start = 0;
      for (let i = chunk.indexOf(10); i !== -1; i = chunk.indexOf(10, start)) {
        pending.push(chunk.subarray(start, i));
        const line = Buffer.concat(pending);
        pending = [];
        start = i + 1;
        // A large item needs only the start of its line.
        const text = line.subarray(0, LINE_BYTES).toString();
        const parsed = parseLine(
          file.parse,
          offset,
          text,
          line.length,
          previous,
        );
        entries.push(...parsed.entries.map(clip));
        previous = parsed.line;
        offset += line.length + 1;
      }
      if (start < chunk.length) pending.push(chunk.subarray(start));
      if (entries.length > 0 && !stopped) onEntries(entries, offset);
    }
  };
  const reading = read().catch((err) => {
    failure = `following the transcript failed: ${err instanceof Error ? err.message : String(err)}`;
    proc.kill();
  });

  const ended = (async () => {
    const code = await proc.exited;
    if (stopped) return "stopped";
    // Lines the process wrote before it ended still come before the end.
    await reading;
    if (failure) return failure;
    if (code === 1) return "no transcript";
    if (code === 2) return `byte ${from} does not start a line`;
    const stderr = await new Response(proc.stderr).text();
    return `following the transcript ended (${code}): ${stderr.trim()}`;
  })();
  return {
    ended,
    stop() {
      stopped = true;
      proc.kill();
    },
  };
}

/**
 * The entries of the line at byte `at` of `bytes` bytes, and the parsed line,
 * which the next line's parse gets as `previous`. A line above LINE_BYTES
 * arrives cut, so it becomes a large item.
 */
function parseLine(
  parse: Format["parse"],
  at: number,
  text: string,
  bytes: number,
  previous: unknown,
): { entries: Entry[]; line: unknown } {
  if (bytes > LINE_BYTES) {
    return {
      entries: [{ ...largeItem(text, bytes), at, n: 0 }],
      line: undefined,
    };
  }
  let line: unknown;
  let items: Item[];
  try {
    line = JSON.parse(text);
    // The parsers trust the field types that the agents write. A line with
    // a wrong type counts as a line that does not parse.
    items = parse(line, previous);
  } catch {
    return { entries: [], line: undefined }; // such as a line a crash left
  }
  return { entries: items.map((item, n) => ({ ...item, at, n })), line };
}

/**
 * The agent's transcript: the script lines that set $f to its newest file,
 * or exit with 1, and the parser of its lines. Null for an agent whose
 * transcript the dashboard does not read.
 */
function transcript(
  agent: Agent,
): { find: string; parse: Format["parse"] } | null {
  const session = agent.agent_session;
  const format = session && FORMATS[session.agent];
  if (!session || !format) return null;
  // Agents report their own session reference to Herdr, so check it: a path
  // must be an absolute transcript path, and an ID must not leave its folder.
  const { kind, value } = session;
  let paths: string[] | undefined;
  if (kind === "path") {
    if (value.startsWith("/") && value.endsWith(".jsonl")) {
      paths = [shellQuote(value)];
    }
  } else if (!value.includes("/")) {
    paths = format.paths?.(shellQuote(value));
  }
  if (!paths) return null;
  return {
    find: `f=$(ls -t ${paths.join(" ")} 2>/dev/null | head -n 1)
[ -n "$f" ] || exit 1`,
    parse: format.parse,
  };
}

/**
 * A shell test that byte `offset` of $f starts a line: it lies within the
 * file, and it is 0 or follows a newline. `$(…)` drops a trailing newline,
 * so it is empty when the byte before is one.
 */
function startsLine(offset: number | string): string {
  return `{ [ ${offset} -le "$(wc -c < "$f")" ] && { [ ${offset} -eq 0 ] || [ -z "$(tail -c +${offset} "$f" | head -c 1)" ]; }; }`;
}

/** Offsets go into shell scripts, so they must be whole numbers. */
function isOffset(n: number): boolean {
  return Number.isSafeInteger(n) && n >= 0;
}
