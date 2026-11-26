// The entries of an Antigravity transcript line. See entries.ts for the model.
//
// Antigravity CLI 1.5.16 writes transcript_full.jsonl in the conversation's
// brain folder: one line per step, each written once, and only appended to
// (docs/antigravity/E1.org). A model step holds the reply, the thinking, and
// the tool calls, which name no ID. Each call's result is a step of its own,
// right after the model step and in the calls' order.

import type { Item } from "./entries.ts";

/**
 * The efforts that end agy's model IDs, weakest first, as its --effort names
 * them: in transcripts, in `agy models`, and through a model gateway.
 */
export const LEVELS = ["low", "medium", "high", "xhigh", "max"];

/** A model ID as its family and the effort that ends it, if one does. */
export function splitLevel(id: string): { base: string; level: string | null } {
  const level = LEVELS.find((l) => id.endsWith(`-${l}`)) ?? null;
  return { base: level ? id.slice(0, -level.length - 1) : id, level };
}

type Step = {
  step_index?: number;
  source?: string;
  type?: string;
  status?: string;
  created_at?: string;
  content?: string;
  thinking?: string;
  tool_calls?: { name?: string; args?: Record<string, unknown> }[];
  model?: string;
  input_tokens?: number;
  cache_read_tokens?: number;
  output_tokens?: number;
  // RUN_COMMAND
  exit_code?: number | null;
  // ERROR_MESSAGE
  error?: string;
};

/** The arguments that name what a call works on, for its one-line title. */
const TITLE_ARGS = [
  "CommandLine",
  "AbsolutePath",
  "Path",
  "TargetFile",
  "DirectoryPath",
  "Query",
  "query",
  "Pattern",
  "toolSummary",
];

/**
 * A subagent's opening prompt arrives as step 0, a SYSTEM_MESSAGE whose
 * sender is the parent's conversation ID (docs/antigravity/E5.org).
 */
const SUBAGENT_PROMPT =
  /^[\s\S]*?<SYSTEM_MESSAGE>\n\[Message\] [^\n]*sender=(?!system )[^\s/]+ priority=\S+ content=([\s\S]*)\n<\/SYSTEM_MESSAGE>$/;

/** The items of one parsed transcript line. */
export function antigravityItems(line: unknown, _previous: unknown): Item[] {
  const step = line as Step;
  const time = step.created_at ?? null;
  const index = step.step_index;
  if (typeof index !== "number") return [];
  if (step.type === "USER_INPUT") {
    // A prompt may quote the tags, so it ends at the last closing one.
    const text = step.content ?? "";
    const open = text.indexOf("<USER_REQUEST>");
    const close = text.lastIndexOf("</USER_REQUEST>");
    const request =
      open < 0 || close < open
        ? text
        : text
            .slice(open + "<USER_REQUEST>".length, close)
            .replace(/^\n/, "")
            .replace(/\n$/, "");
    return [
      {
        kind: "prompt",
        text: request,
        absorbed: false,
        images: [],
        id: String(index),
        time,
      },
    ];
  }
  if (step.source === "SYSTEM") {
    switch (step.type) {
      case "CHECKPOINT":
        return [
          {
            kind: "divider",
            label: "Compacted",
            text: step.content ?? "",
            time,
          },
        ];
      case "ERROR_MESSAGE":
        return [
          { kind: "divider", label: "Error", text: step.error ?? "", time },
        ];
      default: {
        if (!step.content) return [];
        const prompt =
          index === 0 && step.type === "SYSTEM_MESSAGE"
            ? step.content.match(SUBAGENT_PROMPT)?.[1]
            : undefined;
        if (prompt !== undefined) {
          return [
            {
              kind: "prompt",
              text: prompt,
              absorbed: false,
              images: [],
              id: String(index),
              time,
            },
          ];
        }
        return [{ kind: "context", label: "system", text: step.content, time }];
      }
    }
  }
  if (step.type === "PLANNER_RESPONSE") return modelItems(step, index, time);
  // Any other model step is the result of a call, whose ID is its index.
  return [
    {
      kind: "result",
      id: String(index),
      output: resultText(step.content ?? ""),
      error: step.status === "ERROR" || (step.exit_code ?? 0) !== 0,
      diff: null,
      images: [],
      time,
    },
  ];
}

/**
 * The thinking, the reply, the calls, and the context of a model step. Call
 * k gets the index of the step that will hold its result.
 */
function modelItems(step: Step, index: number, time: string | null): Item[] {
  const items: Item[] = [];
  const calls = step.tool_calls ?? [];
  if (step.thinking)
    items.push({ kind: "thinking", text: step.thinking, time });
  if (step.content) {
    items.push({
      kind: "reply",
      text: step.content,
      final: calls.length === 0,
      time,
    });
  }
  for (const [k, call] of calls.entries()) {
    const tool = call.name ?? "tool";
    const args = call.args ?? {};
    const command = args.CommandLine;
    const named =
      TITLE_ARGS.map((key) => args[key]).find(
        (value) => typeof value === "string" && value,
      ) ??
      (tool === "ask_question" ? questionTitle(args.questions) : undefined);
    items.push({
      kind: "call",
      id: String(index + 1 + k),
      tool,
      title: String(named ?? tool).slice(0, 200),
      input:
        typeof command === "string" ? command : JSON.stringify(args, null, 2),
      arguments: args,
      time,
    });
  }
  if (typeof step.input_tokens === "number") {
    items.push({
      kind: "usage",
      model: step.model ?? null,
      tokens:
        step.input_tokens +
        (step.cache_read_tokens ?? 0) +
        (step.output_tokens ?? 0),
      window: null,
      time,
    });
  }
  return items;
}

function questionTitle(questions: unknown): string | undefined {
  if (!Array.isArray(questions)) return undefined;
  const titles = questions
    .map((q) =>
      q &&
      typeof q === "object" &&
      typeof (q as { question?: unknown }).question === "string"
        ? (q as { question: string }).question.trim()
        : "",
    )
    .filter(Boolean);
  return titles.length > 0 ? titles.join(" · ") : undefined;
}

/**
 * A result's text without what Antigravity wraps it in: the times before
 * it, and a command's indented exit line, which also indents the first
 * line of the output. A terminal's output ends its lines with CR LF.
 */
function resultText(text: string): string {
  return text
    .replace(/^((Created|Completed) At: .*\n)+/, "")
    .replace(/^\t{4}(The command .*)\n\t{4}Output:\n\t{4}/m, "$1\nOutput:\n")
    .replace(/\r$/gm, "")
    .trim();
}
