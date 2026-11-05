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
import { codexItems } from "./codex.ts";
import { clip, type Entry, type Item, largeItem } from "./entries.ts";
import { grokItems } from "./grok.ts";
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
type Parse = (line: unknown, previous: unknown) => Item[];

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
  const file = transcript(agent);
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
      `${file.find}
${startsLine(before)} || exit 1
tail -c +${before + 1} "$f" | head -c ${LINE_BYTES + 1} | head -n 1`,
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
      `${file.find}
size=$(wc -c < "$f")
end=${end ?? "$size"}
start=$((end - ${length} > base ? end - ${length} : base))
${startsLine("$end")} && complete=1 || complete=0
echo "$size $start $complete $base"
[ $start -gt $end ] || tail -c +$((start + 1)) "$f" | head -c $((end - start)) | LC_ALL=C grep -a -b '' | LC_ALL=C cut -b 1-${LINE_BYTES + 32}`,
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
    let previous: unknown;
    for (const { at, text, bytes } of sized) {
      const parsed = parseLine(file.parse, at, text, bytes, previous);
      windowEntries.push(...parsed.entries.map(clip));
      previous = parsed.line;
    }
    // This window ends with the line before the newer window's first line,
    // so that line parses again with it: a Codex prompt takes its images
    // from the line before it, and a Pi line its branch change.
    if (first) {
      const { at, text, bytes } = first;
      const again = parseLine(file.parse, at, text, bytes, previous);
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
  const file = transcript(agent);
  const offsets = previous === undefined ? [at] : [previous, at];
  if (!file || !offsets.every(isOffset)) return null;
  const text = await runScript(
    `${file.find}
${offsets
  .map(
    (offset) => `${startsLine(offset)} || exit 1
tail -c +${offset + 1} "$f" | head -c ${ENTRY_BYTES} | head -n 1`,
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
  let parsed: unknown;
  if (previous !== undefined) {
    const before = lines[0] ?? "";
    if (previous + Buffer.byteLength(before) + 1 !== at) return null;
    parsed = parseLine(file.parse, previous, before, 0, undefined).line;
  }
  return parseLine(file.parse, at, lines.at(-1) ?? "", 0, parsed).entries;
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
  // offsets count bytes, so the split works on bytes. It keeps at most the
  // first LINE_BYTES of a line, all that a large item needs, and only counts
  // the rest.
  const read = async () => {
    let offset = from;
    let previous: unknown;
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
        const parsed = parseLine(file.parse, offset, text, bytes, previous);
        entries.push(...parsed.entries.map(clip));
        previous = parsed.line;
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
      proc.kill();
    },
  };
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
): { entries: Entry[]; line: unknown } {
  if (bytes > LINE_BYTES) {
    const large = { ...largeItem(text, bytes), at, n: 0 };
    return { entries: [large], line: large };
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
  const shown = items.filter((item) => item.kind !== "usage");
  return { entries: shown.map((item, n) => ({ ...item, at, n })), line };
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
  return paths.length ? newest(paths) : null;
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
      return `${newest(idPaths("codex", '"$id"'))}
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
        `~/.codex/archived_sessions/rollout-*-${id}.jsonl`,
      ];
    case "grok":
      return [`~/.grok/sessions/*/${id}/updates.jsonl`];
    default:
      return [];
  }
}

/** The script lines that set $f to the newest file of `paths`, or exit with 1 without one and 3 when it cannot be read. */
function newest(paths: string[]): string {
  return `f=$(ls -t ${paths.join(" ")} 2>/dev/null | head -n 1)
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
 * A shell test that byte `offset` of $f starts a line of the conversation:
 * it lies between $base and the file's end, and it is $base or follows a
 * newline. `$(…)` drops a trailing newline, so it is empty when the byte
 * before is one.
 */
function startsLine(offset: number | string): string {
  return `{ [ ${offset} -ge "$base" ] && [ ${offset} -le "$(wc -c < "$f")" ] && { [ ${offset} -eq "$base" ] || [ -z "$(tail -c +${offset} "$f" | head -c 1)" ]; }; }`;
}

/** Offsets go into shell scripts, so they must be whole numbers. */
function isOffset(n: number): boolean {
  return Number.isSafeInteger(n) && n >= 0;
}
