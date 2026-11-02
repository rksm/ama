// Reads an agent's transcript, on this machine or over SSH, and returns the
// time of its last real message, an excerpt for the summary prompt, and the
// session's first prompt.

/** The fields of a Herdr agent entry (`agent.list`) that the AI module reads. */
export type Agent = {
  agent?: string | null;
  agent_session?: AgentSession | null;
  pane_id: string;
  cwd?: string | null;
  agent_status: string;
  /** The terminal title. Claude sets it to the session's topic. */
  terminal_title_stripped?: string | null;
};

export type AgentSession = { agent: string; kind: string; value: string };

/** The SSH command prefix for a remote machine, or null for this machine. */
export type Ssh = readonly string[] | null;

export type Transcript = {
  /** ISO time of the latest real message, or null when unknown. */
  lastActivity: string | null;
  /** Recent prompts and replies, or null when there is no transcript. */
  excerpt: string | null;
  /**
   * The session's first prompt, which usually states the original task. Null
   * when the excerpt holds it already, or when there is no transcript.
   */
  firstPrompt: string | null;
};

/** A prompt a person typed, or text the agent wrote back. */
export type Message = {
  role: "user" | "assistant";
  text: string;
  time: string | null;
};

const NO_TRANSCRIPT: Transcript = {
  lastActivity: null,
  excerpt: null,
  firstPrompt: null,
};

/** `signal` stops the read early, as the server's stop does. */
export async function readTranscript(
  agent: Agent,
  ssh: Ssh,
  signal?: AbortSignal,
): Promise<Transcript> {
  const session = agent.agent_session;
  const format = session && FORMATS[session.agent];
  if (!session || !format) return NO_TRANSCRIPT;
  const find = findTranscript(session, "chat_history.jsonl");
  if (!find) return NO_TRANSCRIPT;

  // One script finds the newest matching file and prints its start and its
  // end. It runs the same way here and on a remote machine, where it reaches
  // `sh` through SSH. Transcripts can reach hundreds of MB, but the first
  // prompt sits near the start and the recent messages at the end. Cut lines
  // do not parse and are skipped, and a Pi branch ends where its older
  // entries were cut off. grep needs -a, or a file with a NUL byte, as a
  // crash can leave, counts as binary.
  const grep = format.lines
    ? `LC_ALL=C grep -a -F ${format.lines.map((l) => `-e ${shellQuote(l)}`).join(" ")}`
    : "";
  const head = format.lines
    ? `${grep} -m ${HEAD_LINES} "$f" | head -c ${HEAD_BYTES}`
    : `head -c ${HEAD_BYTES} "$f"`;
  const tail = format.lines
    ? `${grep} "$f" | tail -c ${TAIL_BYTES}`
    : `tail -c ${TAIL_BYTES} "$f"`;
  const script = `${find}
${head}
echo
echo '${TAIL_START}'
${tail}`;
  const text = await runScript(script, ssh, signal);
  if (text === null) return NO_TRANSCRIPT;

  const split = text.indexOf(`\n${TAIL_START}\n`);
  const messages = format.parse(parseLines(text.slice(split + 1)));
  const first = format
    .parse(parseLines(text.slice(0, Math.max(split, 0))))
    .find((m) => m.role === "user");
  // The excerpt keeps the last few prompts. The first one needs no second copy when it is one of them.
  const kept = messages.filter((m) => m.role === "user").slice(-PROMPT_COUNT);
  const inExcerpt = kept.some(
    (m) => m.text === first?.text && m.time === first.time,
  );
  return {
    lastActivity: latestTime(messages),
    excerpt: buildExcerpt(messages),
    firstPrompt: first && !inExcerpt ? clip(first.text, PROMPT_CHARS) : null,
  };
}

/**
 * The script lines that set $f to the newest transcript file of `session`,
 * or exit with 1, or with 3 when the user cannot read it. Null when the
 * session reference fails the check, or when an ID names no place the
 * dashboard knows. A Grok session is a folder of files, and the caller
 * names the one it reads: summaries read chat_history.jsonl, the
 * conversation page reads updates.jsonl.
 */
export function findTranscript(
  session: AgentSession,
  grokFile: string,
): string | null {
  // Agents report their own session reference to Herdr, so check it: a path
  // must be an absolute transcript path, and an ID must not leave its folder.
  const { agent, kind, value } = session;
  let paths: string[] | null = null;
  if (kind === "path") {
    if (value.startsWith("/") && value.endsWith(".jsonl")) {
      paths = [shellQuote(value)];
    }
  } else if (!value.includes("/")) {
    // Globs from the home folder. Pi reports a path instead of an ID.
    const id = shellQuote(value);
    switch (agent) {
      case "claude":
        paths = [`~/.claude/projects/*/${id}.jsonl`];
        break;
      case "codex":
        paths = [
          `~/.codex/sessions/*/*/*/rollout-*-${id}.jsonl`,
          `~/.codex/archived_sessions/rollout-*-${id}.jsonl`,
        ];
        break;
      case "grok":
        paths = [`~/.grok/sessions/*/${id}/${grokFile}`];
        break;
    }
  }
  if (!paths) return null;
  return `f=$(ls -t ${paths.join(" ")} 2>/dev/null | head -n 1)
[ -n "$f" ] || exit 1
[ -r "$f" ] || { echo "cannot read $f" >&2; exit 3; }`;
}

/**
 * Runs a transcript script here, or on a remote machine through `ssh`, and
 * returns its output. The script exits with 1 when it finds no transcript:
 * then the answer is null.
 */
export async function runScript(
  script: string,
  ssh: Ssh,
  signal?: AbortSignal,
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
          `reading the transcript took more than ${READ_TIMEOUT_MS / 1000} s, or the server stopped`,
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
    throw new Error(
      `reading the transcript failed (${code}): ${stderr.trim()}`,
    );
  }
  return text;
}

const READ_TIMEOUT_MS = 30_000;

// The first prompt sits within the first 8 kB of every transcript on storm.
const HEAD_BYTES = 256_000;
const HEAD_LINES = 20;
// A line between the start and the end of the file. It is not JSON, so it
// cannot be a transcript line.
const TAIL_START = "--- tail ---";

// lessismore: reads only the last 8 MB, so a long Claude or Pi session can
// lose prompts older than that. Codex keeps its message lines first, which
// fit. Revisit when excerpts miss the task an agent works on.
const TAIL_BYTES = 8_000_000;

type Format = {
  /** Text that marks message lines, when other lines fill most of the file. */
  lines?: string[];
  parse: (entries: unknown[]) => Message[];
};

const FORMATS: Record<string, Format> = {
  claude: {
    parse: (entries) => claudeMessages(entries as ClaudeEntry[]),
  },
  codex: {
    // Tool output makes up most of a long rollout.
    lines: [
      '"type":"user_message"',
      '"type":"agent_message"',
      '"type":"UserMessage"',
      '"type":"AgentMessage"',
    ],
    parse: (entries) => codexMessages(entries as CodexEntry[]),
  },
  pi: { parse: (entries) => piMessages(entries as PiEntry[]) },
  grok: {
    parse: (entries) => grokMessages(entries as GrokEntry[]),
  },
};

type Block = { type?: string; text?: string };
type Content = string | Block[] | undefined;

function textOf(content: Content): string {
  if (typeof content === "string") return content.trim();
  if (!Array.isArray(content)) return "";
  return content
    .filter(
      (b) => b.type?.toLowerCase() === "text" && typeof b.text === "string",
    )
    .map((b) => b.text)
    .join("\n")
    .trim();
}

type ClaudeEntry = {
  type?: string;
  timestamp?: string;
  isMeta?: boolean;
  isSidechain?: boolean;
  isCompactSummary?: boolean;
  origin?: { kind?: string } | null;
  message?: { model?: string; content?: Content };
  attachment?: {
    type?: string;
    commandMode?: string;
    origin?: { kind?: string } | null;
    prompt?: Content;
  };
};

// User entries that Claude Code writes itself: command output, shell
// escapes, reminders, interruptions, messages from other Claude sessions,
// and the summary after a compaction. A local command such as /copy or
// /model starts with <command-name> and never reaches the agent.
export const CLAUDE_INJECTED =
  /^(<(task-notification|local-command-[a-z]+|bash-[a-z]+|system-reminder|command-name)>|\[Request interrupted|This session is being continued|Another Claude session sent a message)/;

export function claudeMessages(entries: ClaudeEntry[]): Message[] {
  const messages: Message[] = [];
  for (const e of entries) {
    // A prompt typed while the agent works arrives as a queued command.
    const queued = e.attachment;
    if (
      e.type === "attachment" &&
      queued?.type === "queued_command" &&
      queued.commandMode === "prompt" &&
      queued.origin?.kind === "human"
    ) {
      const text = textOf(queued.prompt);
      if (text)
        messages.push({ role: "user", text, time: e.timestamp ?? null });
      continue;
    }
    const role = e.type;
    if (role !== "user" && role !== "assistant") continue;
    if (e.isMeta || e.isSidechain || e.isCompactSummary) continue;
    // Claude writes "No response requested." as <synthetic> when Herdr
    // restores a session. It is not activity.
    if (role === "assistant" && e.message?.model === "<synthetic>") continue;
    let text = textOf(e.message?.content);
    if (role === "user") {
      // Newer versions mark who sent a prompt: task notifications and other
      // agents are not the user. Older entries have no origin.
      if (e.origin && e.origin.kind !== "human") continue;
      if (CLAUDE_INJECTED.test(text)) continue;
      // A skill command, shown as "/name args".
      if (text.startsWith("<command-message>")) {
        const name = text.match(/<command-name>(.*?)<\/command-name>/s);
        const args = text.match(/<command-args>(.*?)<\/command-args>/s);
        text = `${name?.[1] ?? ""} ${args?.[1] ?? ""}`.trim();
      }
    }
    if (text) messages.push({ role, text, time: e.timestamp ?? null });
  }
  return messages;
}

type CodexEntry = {
  type?: string;
  timestamp?: string;
  payload?: {
    type?: string;
    message?: string;
    item?: { type?: string; content?: Content };
  };
};

// Codex event messages hold only what the user typed and what the agent
// answered. The response items next to them also carry injected context.
// Versions up to 0.14x write user_message and agent_message, later ones
// item_completed with a UserMessage or AgentMessage item.
export function codexMessages(entries: CodexEntry[]): Message[] {
  const messages: Message[] = [];
  for (const e of entries) {
    const p = e.payload;
    if (e.type !== "event_msg" || !p) continue;
    const kind = p.type === "item_completed" ? p.item?.type : p.type;
    const role =
      kind === "user_message" || kind === "UserMessage"
        ? "user"
        : kind === "agent_message" || kind === "AgentMessage"
          ? "assistant"
          : null;
    const text = textOf(
      p.type === "item_completed" ? p.item?.content : p.message,
    );
    if (role && text) messages.push({ role, text, time: e.timestamp ?? null });
  }
  return messages;
}

type PiEntry = {
  type?: string;
  id?: string;
  parentId?: string | null;
  timestamp?: string;
  message?: { role?: string; content?: Content };
};

// A Pi session is a tree. The last entry is the leaf Pi restores, and its
// ancestors form the active branch. Other branches were abandoned.
export function piMessages(entries: PiEntry[]): Message[] {
  const tree = entries.filter(
    (e) => typeof e.id === "string" && "parentId" in e,
  );
  const byId = new Map(tree.map((e) => [e.id, e]));
  const branch = new Set<PiEntry>(); // leaf first; a cycle ends the walk
  let entry = tree.at(-1);
  while (entry && !branch.has(entry)) {
    branch.add(entry);
    entry = byId.get(entry.parentId ?? undefined);
  }
  const messages: Message[] = [];
  for (const e of [...branch].reverse()) {
    const role = e.message?.role;
    // Pi writes a /skill: call as the whole skill text, then the arguments.
    const text = textOf(e.message?.content)
      .replace(/^<skill name="([^"]*)"[^>]*>[\s\S]*?<\/skill>\s*/, "/skill:$1 ")
      .trim();
    if (
      e.type === "message" &&
      (role === "user" || role === "assistant") &&
      text
    ) {
      messages.push({ role, text, time: e.timestamp ?? null });
    }
  }
  return messages;
}

type GrokEntry = {
  type?: string;
  content?: Content;
  prompt_index?: number;
  synthetic_reason?: string;
};

// Grok marks injected user entries with synthetic_reason and numbers the
// prompts a person typed. Its entries have no timestamps.
export function grokMessages(entries: GrokEntry[]): Message[] {
  const messages: Message[] = [];
  for (const e of entries) {
    let text = textOf(e.content);
    if (e.type === "user") {
      if (e.prompt_index === undefined || e.synthetic_reason) continue;
      text = text.replace(/^<user_query>\s*([\s\S]*?)\s*<\/user_query>$/, "$1");
    } else if (e.type !== "assistant") continue;
    if (text) messages.push({ role: e.type, text, time: null });
  }
  return messages;
}

// Skips lines that are not JSON, such as a line the agent is still writing.
function parseLines(text: string): unknown[] {
  return text.split("\n").flatMap((line) => {
    try {
      return [JSON.parse(line)];
    } catch {
      return [];
    }
  });
}

// Transcript lines can be out of order, so take the latest time, not the
// last line.
export function latestTime(messages: Message[]): string | null {
  let latest = -Infinity;
  for (const m of messages) {
    const t = Date.parse(m.time ?? ""); // NaN without a time
    if (t > latest) latest = t;
  }
  return latest === -Infinity ? null : new Date(latest).toISOString();
}

const EXCERPT_CHARS = 12_000;
const PROMPT_COUNT = 3;
const PROMPT_CHARS = 2_000;
const REPLY_CHARS = 3_000;

/**
 * Keeps the last few prompts, which say what the agent was asked to do, and
 * fills the rest of about 12k characters with the newest replies.
 */
export function buildExcerpt(messages: Message[]): string | null {
  const clipped = messages.map((m) => ({
    ...m,
    text: clip(m.text, m.role === "user" ? PROMPT_CHARS : REPLY_CHARS),
  }));
  const prompts = clipped.filter((m) => m.role === "user").slice(-PROMPT_COUNT);
  const keep = new Set(prompts);
  let size = prompts.reduce((sum, m) => sum + m.text.length, 0);
  for (const m of clipped.toReversed()) {
    if (m.role === "user") continue;
    size += m.text.length;
    if (size > EXCERPT_CHARS) break;
    keep.add(m);
  }
  if (keep.size === 0) return null;

  const parts: string[] = [];
  let last = -1;
  clipped.forEach((m, i) => {
    if (!keep.has(m)) return;
    if (i > last + 1) parts.push("[…]");
    parts.push(`${m.role === "user" ? "User" : "Agent"}:\n${m.text}`);
    last = i;
  });
  return parts.join("\n\n");
}

function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  // Cut between words, so that no URL gets cut short and still passes the
  // link filter.
  const half = Math.floor(max / 2);
  const head = text.slice(0, half).replace(/\S*$/, "");
  const tail = text.slice(-half).replace(/^\S*/, "");
  return `${head}\n[…]\n${tail}`;
}

export function shellQuote(s: string): string {
  return `'${s.replaceAll("'", `'\\''`)}'`;
}
