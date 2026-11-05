// Asks Claude for a reply that Robert could send to an agent next: the
// conversation page's generate-recommended-reply. Each call is an isolated
// `claude -p` run: safe mode (no CLAUDE.md, skills, plugins, hooks, or MCP
// servers), no tools, no saved session, its own system prompt, and no
// HERDR_* variables, in the temp folder.

import { tmpdir } from "node:os";
import { type AgentSummary, envWithoutHerdr } from "./summary.ts";
import type { Agent } from "./transcript.ts";

export type ReplyInput = {
  agent: Agent;
  /** The agent's stored summary, or null when it has none. */
  summary: (AgentSummary & { outdated: boolean }) | null;
  /** The transcript excerpt, or the pane's recent text without a transcript. */
  text: string;
  from: "transcript" | "pane";
  /** The session's first prompt, when the excerpt does not hold it. */
  firstPrompt?: string | null;
  /** The prompt box's text, which the reply goes into. */
  draft: string;
};

// Robert's choice: a reply needs speed more than depth.
const MODEL = "haiku";
const EFFORT = "medium";
const CLAUDE_TIMEOUT_MS = 60_000;

const SYSTEM = `You write the next prompt that Robert sends to one of his coding agents. Robert runs many coding agents in Herdr, a terminal multiplexer, and watches them on a dashboard. The message holds what the dashboard knows about one agent: its summary, which can be outdated, and its recent messages, which are current.

Write the reply that moves the work forward: answer the agent's question, approve or turn down what it proposes, or give it the next step.
- Write as Robert, to the agent, in the language and tone of his earlier prompts. Keep it short and plain.
- Use only facts from the message. Do not make up file names, commands, or results. Where the reply needs a fact that only Robert knows, write a placeholder in angle brackets, such as <the release date>.
- The message can end with Robert's draft from his prompt box. The draft stays in the box, and your text goes in next to it, so never repeat or rephrase the draft. Take it as what the reply must say, and write only what it leaves out. When the draft says it all, answer with a short closing sentence.
- Answer with the reply text only: no preamble, no quotes, no explanation.`;

/** Claude runs until it answers, `signal` aborts it, or it times out. */
export async function writeReply(
  input: ReplyInput,
  signal?: AbortSignal,
): Promise<string> {
  const proc = Bun.spawn(
    [
      "claude",
      "-p",
      "--safe-mode",
      "--no-session-persistence",
      "--strict-mcp-config",
      "--tools",
      "",
      "--model",
      MODEL,
      "--effort",
      EFFORT,
      "--system-prompt",
      SYSTEM,
      "--output-format",
      "json",
    ],
    {
      cwd: tmpdir(),
      env: envWithoutHerdr(),
      stdin: new Blob([replyPrompt(input)]),
      stdout: "pipe",
      stderr: "pipe",
      timeout: CLAUDE_TIMEOUT_MS,
      signal,
    },
  );
  const [stdout, stderr] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (proc.signalCode) throw new Error(`claude killed by ${proc.signalCode}`);
  return readReply(stdout, stderr);
}

export function replyPrompt({
  agent,
  summary,
  text,
  from,
  firstPrompt,
  draft,
}: ReplyInput): string {
  const known = summary
    ? `The dashboard's summary${summary.outdated ? ", written before the agent's latest messages" : ""}:
- Work: ${summary.work}
- Status: ${summary.status}
- Next: ${summary.next}

`
    : "";
  const first = firstPrompt
    ? `The session's first prompt:
-----
${firstPrompt}
-----

`
    : "";
  const typed = draft.trim()
    ? `

Robert's draft in the prompt box, which your text goes into:
-----
${draft}
-----`
    : "";
  return `Agent: ${agent.agent ?? "unknown"}
Directory: ${agent.cwd ?? "unknown"}
Terminal title: ${agent.terminal_title_stripped || "none"}
Herdr state: ${agent.agent_status}

${known}${first}${from === "transcript" ? 'Recent messages, oldest first. "[…]" marks left-out parts.' : "Recent terminal text of the agent's pane:"}
-----
${text}
-----${typed}`;
}

/** The reply in Claude's JSON answer. Throws with Claude's error when there is none. */
export function readReply(stdout: string, stderr: string): string {
  let answer: { is_error?: unknown; result?: unknown } | undefined;
  try {
    answer = JSON.parse(stdout);
  } catch {
    // Claude failed before it could answer. Its error output tells why.
  }
  const result = typeof answer?.result === "string" ? answer.result.trim() : "";
  if (answer?.is_error === false && result) return result;
  const why = result || stderr.trim().split("\n").slice(-5).join("\n");
  throw new Error(`claude failed: ${why || "no answer"}`);
}
