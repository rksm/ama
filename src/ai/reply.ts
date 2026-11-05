// Asks a model for a reply that Robert could send to an agent next: the
// conversation page's generate-recommended-reply. config.yaml's reply
// section picks the harness, Claude Code, Codex, or Pi, and its model,
// effort, and instructions. Each call is an isolated one-shot run without
// tools, skills, plugins, hooks, MCP servers, context files, a saved
// session, or HERDR_* variables. Codex runs as it does for the summaries.

import { tmpdir } from "node:os";
import {
  type AgentSummary,
  EFFORTS,
  type Effort,
  envWithoutHerdr,
  runCodex,
} from "./summary.ts";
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

export const HARNESSES = ["claude", "codex", "pi"] as const;
export type Harness = (typeof HARNESSES)[number];

/** The efforts that each harness takes, by its own names for them. */
export const REPLY_EFFORTS: Record<Harness, readonly string[]> = {
  claude: ["low", "medium", "high", "xhigh", "max"],
  codex: EFFORTS,
  pi: ["off", "minimal", "low", "medium", "high", "xhigh", "max"],
};

/** How the reply runs. config.yaml's reply section sets it. */
export interface ReplyOptions {
  harness: Harness;
  /** The model, by the harness's name for it. */
  model: string;
  /** One of the harness's REPLY_EFFORTS. */
  effort: string;
  /** Codex's fast mode, service_tier=fast. Only codex takes it. */
  fast: boolean;
  /** The instructions. The message with what the dashboard knows about the agent follows them. */
  prompt: string;
}

// Robert's choice: a reply needs speed more than depth.
export const DEFAULT_REPLY: ReplyOptions = {
  harness: "claude",
  model: "haiku",
  effort: "medium",
  fast: false,
  prompt: `You write the next prompt that Robert sends to one of his coding agents. Robert runs many coding agents in Herdr, a terminal multiplexer, and watches them on a dashboard. The message holds what the dashboard knows about one agent: its summary, which can be outdated, and its recent messages, which are current.

Write the reply that moves the work forward: answer the agent's question, approve or turn down what it proposes, or give it the next step.
- Write as Robert, to the agent, in the language and tone of his earlier prompts. Keep it short and plain.
- Use only facts from the message. Do not make up file names, commands, or results. Where the reply needs a fact that only Robert knows, write a placeholder in angle brackets, such as <the release date>.
- The message can end with Robert's draft from his prompt box. The draft stays in the box, and your text goes in next to it, so never repeat or rephrase the draft. Take it as what the reply must say, and write only what it leaves out. When the draft says it all, answer with a short closing sentence.
- Answer with the reply text only: no preamble, no quotes, no explanation.`,
};

const TIMEOUT_MS = 60_000;

const CODEX_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["reply"],
  properties: { reply: { type: "string" } },
};

/** The harness runs until it answers, `signal` aborts it, or it times out. */
export async function writeReply(
  input: ReplyInput,
  options: ReplyOptions,
  signal?: AbortSignal,
): Promise<string> {
  const message = replyPrompt(input);
  const { model, effort, fast, prompt } = options;
  switch (options.harness) {
    case "claude": {
      const { stdout, stderr } = await run(
        [
          "claude",
          "-p",
          "--safe-mode",
          "--no-session-persistence",
          "--strict-mcp-config",
          "--tools",
          "",
          "--model",
          model,
          "--effort",
          effort,
          "--system-prompt",
          prompt,
          "--output-format",
          "json",
        ],
        message,
        signal,
      );
      return readReply(stdout, stderr);
    }
    case "codex": {
      // `codex exec` takes no system prompt, so the instructions lead the prompt.
      const output = await runCodex(
        `${prompt}\n\n${message}`,
        CODEX_SCHEMA,
        { model, effort: effort as Effort, fast },
        signal,
      );
      const reply = (output as { reply?: unknown } | null)?.reply;
      if (typeof reply === "string" && reply.trim()) return reply.trim();
      throw new Error(
        `Codex output does not match the schema: ${JSON.stringify(output)}`,
      );
    }
    case "pi": {
      const { stdout, stderr, code } = await run(
        [
          "pi",
          "-p",
          "--no-session",
          "--no-tools",
          "--no-extensions",
          "--no-skills",
          "--no-mcp",
          "--no-context-files",
          "--model",
          model,
          "--thinking",
          effort,
          "--system-prompt",
          prompt,
        ],
        message,
        signal,
      );
      const reply = stdout.trim();
      if (code === 0 && reply) return reply;
      throw new Error(
        `pi failed (exit ${code}): ${stderr.trim().split("\n").slice(-5).join("\n") || "no answer"}`,
      );
    }
  }
}

/** Runs a harness in the temp folder, with the message on stdin. */
async function run(
  argv: string[],
  message: string,
  signal?: AbortSignal,
): Promise<{ stdout: string; stderr: string; code: number }> {
  const proc = Bun.spawn(argv, {
    cwd: tmpdir(),
    env: envWithoutHerdr(),
    stdin: new Blob([message]),
    stdout: "pipe",
    stderr: "pipe",
    timeout: TIMEOUT_MS,
    signal,
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (proc.signalCode)
    throw new Error(`${argv[0]} killed by ${proc.signalCode}`);
  return { stdout, stderr, code };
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

/** The reply in Claude Code's JSON answer. Throws with Claude's error when there is none. */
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
