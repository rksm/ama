// Stands in for `claude` in the tests of the Claude adapter. It replays the
// stdout lines that a real Claude wrote in a live run (FAKE_CLAUDE_LINES), in
// their order. It stops at three kinds of line:
//
// - before a control_response, until the SDK sends a control request, which
//   that response answers;
// - after a control_request of Claude's own, such as can_use_tool, until the
//   SDK answers it, or until an interrupt makes Claude take it back;
// - before a turn's init, until the SDK sends a prompt, unless a task
//   notification starts the turn.
//
// A line {"type":"fake_exit"} ends it with its code or signal. It writes its
// arguments and every line that it reads to FAKE_CLAUDE_LOG, so that a test
// sees what the adapter sent.
//
// FAKE_CLAUDE_LINES can name several files with ":" between them. Each start
// replays the next one, and the last one again after that, as for a rewind,
// which starts Claude again.

import { appendFileSync, existsSync, readFileSync } from "node:fs";

type Line = Record<string, unknown> & { type: string };

const args = process.argv.slice(2);
const logFile = process.env.FAKE_CLAUDE_LOG as string;
const files = (process.env.FAKE_CLAUDE_LINES as string).split(":");
const starts = existsSync(logFile)
  ? readFileSync(logFile, "utf8")
      .split("\n")
      .filter((line) => line.startsWith('{"args":')).length
  : 0;
const lines: Line[] = readFileSync(
  files[Math.min(starts, files.length - 1)] as string,
  "utf8",
)
  .split("\n")
  .filter(Boolean)
  .map((line) => JSON.parse(line));
appendFileSync(logFile, `${JSON.stringify({ args })}\n`);

// The recording ran under other session IDs: its first one becomes the
// one that the adapter named. A later one, as after /clear, stays.
const flag = (name: string) =>
  args.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
const own = flag("session-id") ?? flag("resume");
const recorded = lines.find((line) => line.session_id)?.session_id as string;
const write = (line: Line) => {
  const text = JSON.stringify(line);
  process.stdout.write(
    `${own && recorded ? text.replaceAll(recorded, own) : text}\n`,
  );
};

let next = 0;
/** The prompts that no turn has started on yet. */
let prompts = 0;
/** The ID of Claude's own request that waits for the SDK's answer. */
let waiting: string | null = null;
/** Whether a task notification came, which starts a turn by itself. */
let notified = false;

function exit(line: Line): never {
  if (typeof line.signal === "string") {
    process.kill(process.pid, line.signal as NodeJS.Signals);
  }
  process.exit(Number(line.code ?? 0));
}

// Each turn starts with an init. A state "running" comes also after a request.
const turnStart = (line: Line) =>
  line.type === "system" && line.subtype === "init";

/** Writes the lines up to the next stop. */
function go(): void {
  while (next < lines.length && !waiting) {
    const line = lines[next] as Line;
    if (line.type === "fake_exit") exit(line);
    if (line.type === "control_response") return;
    if (turnStart(line)) {
      if (notified) notified = false;
      else if (prompts === 0) return;
      else prompts -= 1;
    }
    next += 1;
    write(line);
    if (line.type === "system" && line.subtype === "task_notification") {
      notified = true;
    }
    if (line.type === "control_request") waiting = line.request_id as string;
  }
}

/**
 * Whether a recorded answer fits the SDK's request. The reads of the context,
 * of the settings after a turn, and of the MCP servers take only an answer
 * of their kind, so that a late read cannot take the answer of an interrupt.
 */
function fits(subtype: string, response: Record<string, unknown>): boolean {
  const reads: Record<string, string> = {
    get_context_usage: "totalTokens",
    get_settings: "applied",
    mcp_status: "mcpServers",
  };
  const own = reads[subtype];
  const inner = (response.response ?? {}) as Record<string, unknown>;
  return own
    ? own in inner
    : !Object.values(reads).some((field) => field in inner);
}

function answer(request: Line): void {
  // An interrupt makes Claude take back its own request first.
  if (lines[next]?.type === "control_cancel_request") {
    write(lines[next] as Line);
    next += 1;
    waiting = null;
  }
  // Claude answers the reads after a turn in either order, so the answer
  // comes from the recorded answers that follow, as the first that fits.
  const subtype = (request.request as { subtype: string }).subtype;
  let at = next;
  while (
    lines[at]?.type === "control_response" &&
    !fits(subtype, lines[at]?.response as Record<string, unknown>)
  ) {
    at += 1;
  }
  const recorded = lines[at];
  const response =
    recorded?.type === "control_response"
      ? (recorded.response as Record<string, unknown>)
      : null;
  if (response) lines.splice(at, 1);
  write({
    type: "control_response",
    response: {
      ...(response ?? { subtype: "success", response: {} }),
      request_id: request.request_id,
    },
  });
  go();
}

// A Claude that refuses to start writes its lines before any answer.
if (lines[0]?.type !== "control_response") go();

let text = "";
for await (const chunk of process.stdin) {
  text += chunk;
  let end = text.indexOf("\n");
  while (end >= 0) {
    const line = JSON.parse(text.slice(0, end)) as Line;
    text = text.slice(end + 1);
    end = text.indexOf("\n");
    appendFileSync(logFile, `${JSON.stringify(line)}\n`);
    if (line.type === "control_request") answer(line);
    else if (
      line.type === "control_response" &&
      (line.response as { request_id: string }).request_id === waiting
    ) {
      waiting = null;
      go();
    }
    // A message with a priority goes into the running turn.
    else if (line.type === "user" && !line.priority) {
      prompts += 1;
      go();
    }
  }
}
