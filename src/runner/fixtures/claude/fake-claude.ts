// Stands in for `claude` in the tests of the Claude adapter. It replays the
// stdout lines that a real Claude wrote in a live run (FAKE_CLAUDE_LINES), in
// their order: it stops before each control_response until the SDK sends a
// control request, which that response answers, and after each result until
// the SDK sends the next prompt. A line {"type":"fake_exit"} ends it with its
// code or signal. It writes its arguments and every line that it reads to
// FAKE_CLAUDE_LOG, so that a test sees what the adapter sent.

import { appendFileSync, readFileSync } from "node:fs";

type Line = Record<string, unknown> & { type: string };

const args = process.argv.slice(2);
const logFile = process.env.FAKE_CLAUDE_LOG as string;
const lines: Line[] = readFileSync(
  process.env.FAKE_CLAUDE_LINES as string,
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
let running = false;

function exit(line: Line): never {
  if (typeof line.signal === "string") {
    process.kill(process.pid, line.signal as NodeJS.Signals);
  }
  process.exit(Number(line.code ?? 0));
}

/** Writes the lines up to the next stop. */
function go(): void {
  running = true;
  while (next < lines.length) {
    const line = lines[next] as Line;
    if (line.type === "fake_exit") exit(line);
    if (line.type === "control_response") return;
    next += 1;
    write(line);
    if (line.type === "result") {
      running = false;
      if (lines[next]?.type === "fake_exit") exit(lines[next] as Line);
      return;
    }
  }
}

function answer(request: Line): void {
  const recorded = lines[next];
  const response =
    recorded?.type === "control_response"
      ? (recorded.response as Record<string, unknown>)
      : { subtype: "success", response: {} };
  if (recorded?.type === "control_response") next += 1;
  write({
    type: "control_response",
    response: { ...response, request_id: request.request_id },
  });
  if (running) go();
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
    // A message with a priority goes into the running turn.
    else if (line.type === "user" && !line.priority) go();
  }
}
